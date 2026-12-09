/**
 * Live decode rate for running children — tailing, not guessing.
 *
 * The child metrics bus event fires only at settle, so a live child rate must
 * come from the child's session JSONL, the same file Pi writes while the child
 * generates. Each tracked child is read incrementally (byte offset + held
 * partial line); new timed assistant messages enter a last-five rolling
 * window, and the aggregate rate is total windowed output over total windowed
 * duration across running children — sum over sum, never a mean of rates.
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
/** Per-tick read cap so one pathological file cannot stall the line. */
const MAX_READ_BYTES = 8 * 1_048_576;

interface TailState {
	path?: string;
	pathAttempts: number;
	offset: number;
	/** Undecoded bytes of the line still arriving. */
	remainder: Buffer;
	window: TimedMessage[];
	/** Last seen mtime, to detect truncate-and-rewrite at the same size. */
	mtimeMs?: number;
	resolvePath: PathResolver;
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
	/** True while one `tick()` is still reading; the re-entrancy guard below. */
	private ticking = false;

	constructor(options: LiveChildTailsOptions = {}) {
		this.openFile = options.openFile ?? defaultOpenFile;
	}

	/** Start tailing one running child. Returns false if already tracked. */
	track(taskId: string, resolvePath: PathResolver): boolean {
		if (this.tails.has(taskId)) return false;
		this.tails.set(taskId, { pathAttempts: 0, offset: 0, remainder: Buffer.alloc(0), window: [], resolvePath });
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
	 * overlapping ticks would read the same offset (it only advances once an
	 * awaited read returns), pushing the same lines into the window twice and
	 * inflating the child rate, and would each add their own byte count onto
	 * the offset, leaving it past a line boundary. A beat that finds a tick in
	 * flight is therefore skipped — it returns false without touching any tail —
	 * rather than queued: awaiting the pending tick and then re-reading would
	 * stack one read burst per slow disk, while a skip loses nothing, because
	 * the offset only advances on completed reads, so the next beat still sees
	 * every byte this one skipped, and the pending tick reports (and repaints) on
	 * its own when it lands.
	 */
	async tick(): Promise<boolean> {
		if (this.ticking) return false;
		this.ticking = true;
		try {
			let changed = false;
			for (const [taskId, tail] of [...this.tails]) {
				try {
					changed = (await this.tickOne(taskId, tail)) || changed;
				} catch {
					// A vanished or unreadable file resets the child's window; its
					// rate simply stops contributing until new lines arrive.
					tail.offset = 0;
					tail.remainder = Buffer.alloc(0);
					tail.window = [];
				}
			}
			return changed;
		} finally {
			// Cleared on every path, including a thrown read, so one bad beat can
			// never wedge the line's child rate for good.
			this.ticking = false;
		}
	}

	private async tickOne(taskId: string, tail: TailState): Promise<boolean> {
		if (tail.path === undefined) {
			tail.pathAttempts += 1;
			const path = await tail.resolvePath();
			if (typeof path !== "string" || path.length === 0) {
				// Bounded retries: the launch record should gain its sessionPath
				// within moments; a child that never resolves degrades off.
				if (tail.pathAttempts >= MAX_PATH_ATTEMPTS) this.untrack(taskId);
				return false;
			}
			tail.path = path;
			tail.offset = 0;
			tail.remainder = Buffer.alloc(0);
			tail.window = [];
		}
		const handle = await this.openFile(tail.path);
		try {
			const stat = await handle.stat();
			const size = stat.size;
			if (size < tail.offset || (size <= tail.offset && tail.mtimeMs !== undefined && stat.mtimeMs !== tail.mtimeMs)) {
				// Truncated, or truncated and rewritten at the same size: start
				// over instead of reading garbage or missing the rewrite.
				tail.offset = 0;
				tail.remainder = Buffer.alloc(0);
				tail.window = [];
			}
			tail.mtimeMs = stat.mtimeMs;
			const length = Math.min(size - tail.offset, MAX_READ_BYTES);
			if (length <= 0) return false;
			const buffer = Buffer.allocUnsafe(length);
			// Advance by what one read actually returned, never by the requested
			// length: a short read would otherwise skip bytes and desync every
			// later line at an arbitrary offset.
			const { bytesRead } = await handle.read(buffer, 0, length, tail.offset);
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
