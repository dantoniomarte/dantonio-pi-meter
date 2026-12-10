/**
 * Live decode rate for running children — tailing, not guessing.
 *
 * The child metrics bus event fires only at settle, so a live child rate must
 * come from the child's session JSONL, the same file Pi writes while the child
 * generates. Each tracked child is read incrementally (byte offset + held
 * partial line); new timed assistant messages enter a last-five rolling
 * window, and the aggregate rate is total windowed output over total windowed
 * duration across running children — sum over sum, never a mean of rates.
 * A child's first attach starts inside the last 64 KiB of its file, so a long
 * running session is not replayed from byte 0 for a five-message window.
 *
 * All reads are best-effort: a missing file or an unreadable line degrades to
 * "no rate", never to an invented number.
 */

import { open } from "node:fs/promises";

export interface TimedMessage {
	output: number;
	durationMs: number;
}

/** One timed assistant JSONL line; anything else is not a data point. */
export function parseTimedLine(line: string): TimedMessage | undefined {
	if (!line.trim()) return undefined;
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!entry || typeof entry !== "object") return undefined;
	const message = (entry as { message?: unknown }).message;
	if (!message || typeof message !== "object") return undefined;
	const candidate = message as { role?: unknown; usage?: { output?: unknown }; durationMs?: unknown };
	if (candidate.role !== "assistant") return undefined;
	const duration = candidate.durationMs;
	if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) return undefined;
	const output = candidate.usage?.output;
	if (typeof output !== "number" || !Number.isFinite(output) || output <= 0) return undefined;
	return { output, durationMs: duration };
}

/** Rolling window size per child: fresh enough, stable enough. */
const WINDOW = 5;
/** A single JSONL line can be large; past this many bytes it is skipped, not parsed. */
const MAX_REMAINDER = 1_048_576;
/** Path-resolution attempts before a child degrades to "no live rate". */
const MAX_PATH_ATTEMPTS = 40;
/**
 * Per-read byte cap: a tick reads at most this much, and a session file above
 * it is never buffered whole (the timing join in child-sessions shares it).
 */
export const MAX_READ_BYTES = 8 * 1_048_576;
/**
 * First attach looks back at most this far. Only the newest messages can enter
 * the last-WINDOW rolling window, so replaying a long child's whole history
 * would cost reads whose lines the window drops anyway.
 */
const FIRST_ATTACH_BYTES = 64 * 1024;

interface TailState {
	path?: string;
	pathAttempts: number;
	offset: number;
	/** Undecoded bytes of the line still arriving. */
	remainder: Buffer;
	/**
	 * True once the tail positioned itself on its first stat. A truncation reset
	 * re-reads from the start of the rewritten file; only the very first attach
	 * to a long history starts at its end.
	 */
	primed: boolean;
	window: TimedMessage[];
	/** Last seen mtime, to detect truncate-and-rewrite at the same size. */
	mtimeMs?: number;
	resolvePath: PathResolver;
	/**
	 * True while one read of this child is in flight. It lives on the tail, not
	 * on the instance: a handle that never settles must hold up its own child
	 * only, and untracking that child drops the flag with the rest of its state.
	 */
	reading: boolean;
}

type PathResolver = () => Promise<string | null | undefined>;

/** The slice of a file handle a tail needs; a test can wrap it to hold a read. */
export interface TailFileHandle {
	stat(): Promise<{ size: number; mtimeMs: number }>;
	read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
	close(): Promise<void>;
}

/** Opens one child session file for reading. */
export type TailOpener = (path: string) => Promise<TailFileHandle>;

const defaultOpenFile: TailOpener = (path) => open(path, "r");

/** Knobs for the incremental reads. */
export interface LiveChildTailsOptions {
	/**
	 * Injectable file opener: the default opens the session file read-only.
	 * Tests wrap the handle to hold one read in flight, which is the only way
	 * to observe a tick that starts while the previous one is still reading.
	 */
	openFile?: TailOpener;
}

/**
 * Incremental JSONL tails for running children. The meter drives `tick()` on
 * its render cadence (only while children are tracked — never on an idle
 * clock) and reads `rate()` when painting the line.
 */
export class LiveChildTails {
	private tails = new Map<string, TailState>();
	private readonly openFile: TailOpener;

	constructor(options: LiveChildTailsOptions = {}) {
		this.openFile = options.openFile ?? defaultOpenFile;
	}

	/** Start tailing one running child. Returns false if already tracked. */
	track(taskId: string, resolvePath: PathResolver): boolean {
		if (this.tails.has(taskId)) return false;
		this.tails.set(taskId, { pathAttempts: 0, offset: 0, remainder: Buffer.alloc(0), window: [], primed: false, resolvePath, reading: false });
		return true;
	}

	/** Stop tailing one child. Returns true when it was tracked. */
	untrack(taskId: string): boolean {
		return this.tails.delete(taskId);
	}

	clear(): void {
		this.tails.clear();
	}

	get size(): number {
		return this.tails.size;
	}

	/** Aggregate windowed rate across tracked children: sum over sum. */
	rate(): number | undefined {
		let output = 0;
		let durationMs = 0;
		for (const tail of this.tails.values()) {
			for (const message of tail.window) {
				output += message.output;
				durationMs += message.durationMs;
			}
		}
		return durationMs > 0 && output > 0 ? output / (durationMs / 1000) : undefined;
	}

	/**
	 * Read every tracked child's new lines once. Returns true when any timed
	 * message was counted (so the caller repaints), false otherwise.
	 *
	 * Re-entrancy: the meter fires this on a 250 ms cadence without awaiting it,
	 * so a slow read can still be in flight when the next beat arrives. Two
	 * overlapping reads of one child would read the same offset (it only
	 * advances once an awaited read returns), pushing the same lines into the
	 * window twice and inflating the child rate, and would each add their own
	 * byte count onto the offset, leaving it past a line boundary.
	 *
	 * The guard is therefore per child, never per instance: a beat skips exactly
	 * the children whose previous read is still in flight and reads the rest. A
	 * read that never settles — a hung FUSE/NFS-style handle — consequently
	 * holds up only its own child; every other child, including one tracked
	 * after it, keeps reading on the next beat, and untracking or clearing the
	 * stalled child drops the tail and with it the stall. A read is also skipped,
	 * never queued: awaiting the pending one and re-reading would stack a read
	 * burst per slow disk, while a skip loses nothing, because the offset only
	 * advances on completed reads, so the next beat still sees every byte this
	 * one skipped, and the pending read reports (and repaints) on its own when it
	 * lands. Each read reports into its child's tail, and a read that lands after
	 * that child was untracked, cleared or re-tracked no longer finds its tail
	 * tracked: it is discarded, so a stale line can never reach a window and an
	 * offset can never advance twice.
	 */
	async tick(): Promise<boolean> {
		let changed = false;
		for (const [taskId, tail] of [...this.tails]) {
			// This child is still reading: skip it alone, never the whole beat.
			if (tail.reading) continue;
			tail.reading = true;
			try {
				if (await this.tickOne(taskId, tail)) changed = true;
			} catch {
				// A vanished or unreadable file resets the child's window; its rate
				// simply stops contributing until new lines arrive.
				this.resetTail(tail);
			} finally {
				// Cleared on every path this run can reach, a thrown read included,
				// so the child reads again on the next beat. A read that never
				// settles never reaches this point, and does not need to: the only
				// thing waiting on it is this child.
				tail.reading = false;
			}
		}
		return changed;
	}

	/**
	 * Drop a tail's decoded state, keeping its path, its read attempts and its
	 * first-attach marker: a truncation reset re-reads the rewritten file from
	 * its start and must never jump to the tail again.
	 */
	private resetTail(tail: TailState): void {
		tail.offset = 0;
		tail.remainder = Buffer.alloc(0);
		tail.window = [];
	}

	/**
	 * True while this read still belongs to a tracked child. Untracking,
	 * clearing or re-tracking a child replaces or removes its tail, so a read
	 * that lands afterwards can tell that its result is no longer wanted.
	 */
	private isTracked(taskId: string, tail: TailState): boolean {
		return this.tails.get(taskId) === tail;
	}

	private async tickOne(taskId: string, tail: TailState): Promise<boolean> {
		if (tail.path === undefined) {
			tail.pathAttempts += 1;
			const path = await tail.resolvePath();
			if (!this.isTracked(taskId, tail)) return false;
			if (typeof path !== "string" || path.length === 0) {
				// Bounded retries: the launch record should gain its sessionPath
				// within moments; a child that never resolves degrades off.
				if (tail.pathAttempts >= MAX_PATH_ATTEMPTS) this.untrack(taskId);
				return false;
			}
			tail.path = path;
			this.resetTail(tail);
		}
		const handle = await this.openFile(tail.path);
		try {
			const stat = await handle.stat();
			// Checked after every await: a read that outlived its child must not
			// touch the tail it was reading.
			if (!this.isTracked(taskId, tail)) return false;
			const size = stat.size;
			if (!tail.primed) {
				// First attach to a child that may already be long: start near the end
				// of the file instead of replaying a history the window cannot hold.
				// The remainder stays empty, so a line cut by the window start parses
				// as the fragment it is and is skipped — never decoded as a message.
				tail.offset = Math.max(0, size - FIRST_ATTACH_BYTES);
				tail.primed = true;
			} else if (size < tail.offset || (size <= tail.offset && tail.mtimeMs !== undefined && stat.mtimeMs !== tail.mtimeMs)) {
				// Truncated, or truncated and rewritten at the same size: start
				// over instead of reading garbage or missing the rewrite.
				this.resetTail(tail);
			}
			tail.mtimeMs = stat.mtimeMs;
			const length = Math.min(size - tail.offset, MAX_READ_BYTES);
			if (length <= 0) return false;
			const buffer = Buffer.allocUnsafe(length);
			// Advance by what one read actually returned, never by the requested
			// length: a short read would otherwise skip bytes and desync every
			// later line at an arbitrary offset.
			const { bytesRead } = await handle.read(buffer, 0, length, tail.offset);
			if (!this.isTracked(taskId, tail)) return false;
			if (bytesRead <= 0) return false;
			tail.offset += bytesRead;
			let changed = false;
			// Reassemble at byte level: a chunk boundary can fall inside a
			// multi-byte UTF-8 character, so only complete lines are decoded and
			// the rest is held as raw bytes until the shard arrives.
			const data = Buffer.concat([tail.remainder, buffer.subarray(0, bytesRead)]);
			const lines: string[] = [];
			let start = 0;
			for (let nl = data.indexOf(10, start); nl !== -1; start = nl + 1, nl = data.indexOf(10, start)) {
				lines.push(data.subarray(start, nl).toString("utf8"));
			}
			// `start` indexes the bytes after the last newline: the partial line.
			tail.remainder = data.subarray(start);
			if (tail.remainder.length > MAX_REMAINDER) tail.remainder = Buffer.alloc(0);
			for (const line of lines) {
				const message = parseTimedLine(line);
				if (!message) continue;
				tail.window.push(message);
				if (tail.window.length > WINDOW) tail.window.shift();
				changed = true;
			}
			return changed;
		} finally {
			await handle.close();
		}
	}
}
