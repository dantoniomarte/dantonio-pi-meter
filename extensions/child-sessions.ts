/**
 * Child session timing: the decode time pi-meter cannot get from the bus.
 *
 * gentle-pi's child metrics event (`gentle:runtime-metrics:child/v1`) fires
 * once at settle and carries no per-response timing, so the combined session
 * average joins two files Pi itself writes — no host changes:
 *
 * 1. Task record: `<agentHome>/gentle-agents/tasks/<taskId>.json`, whose
 *    `task.sessionPath` points at the child's session JSONL.
 * 2. Child session JSONL: assistant entries carry `message.usage.output` and
 *    `message.durationMs` (monotonic generation duration, absent for legacy
 *    messages). Entries with `stopReason: "error"` report `output: 0`, so the
 *    `output > 0` rule already excludes them — no special-casing.
 *
 * All reads are best-effort: any missing or malformed input degrades to "no
 * timing" and the child still counts its relay-reported tokens. The session
 * JSONL is read under a cap: the path is opened non-blocking, the open handle
 * is `fstat`-ed, and the file is skipped unless that handle is a regular file
 * no larger than the shared read cap — so the verdict describes the file that
 * is actually read, and a `sessionPath` swapped for a fifo cannot block the
 * reader. Reads never go past the `fstat`-ed size. The task record is the
 * host's own small join file.
 */

import { constants } from "node:fs";
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { MAX_READ_BYTES, parseTimedLine } from "./child-live.ts";
import type { ChildTiming } from "./state.ts";

export type { ChildTiming };

/** Same task-id safety rule gentle-pi's own history uses. */
const SAFE_ID = /^[a-z0-9-]+$/i;

/**
 * A task id is safe to join into a path only when it is a non-empty string
 * that matches SAFE_ID. The explicit type check matters: `SAFE_ID.test()`
 * coerces a non-string to `"undefined"`, which would look like a safe id.
 */
function isSafeTaskId(taskId: unknown): taskId is string {
	return typeof taskId === "string" && taskId.length > 0 && SAFE_ID.test(taskId);
}

/** Sum `durationMs`/`output` over timed assistant entries; ignore the rest. */
export function parseTimedMessages(text: string): ChildTiming {
	let generationMs = 0;
	let timedOutput = 0;
	for (const line of text.split("\n")) {
		const message = parseTimedLine(line);
		if (!message) continue;
		generationMs += message.durationMs;
		timedOutput += message.output;
	}
	return { generationMs, timedOutput };
}

/**
 * Mirror gentle-pi's agent-home resolution so both packages read the same
 * directory: `GENTLE_PI_AGENT_HOME`, then `PI_CODING_AGENT_DIR`, then the
 * default `~/.pi/agent`.
 */
export function resolveAgentHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.GENTLE_PI_AGENT_HOME || env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/**
 * Read one task record's session path without interpreting it: the shared
 * file-access half of both the timing join and the live-tail path read.
 * Returns undefined for an unsafe id or a missing/unreadable record, null
 * when the record exists but names no session yet, the path otherwise.
 */
async function readTaskSessionPath(agentHome: string, taskId: string): Promise<string | null | undefined> {
	if (!isSafeTaskId(taskId)) return undefined;
	try {
		const record = JSON.parse(await readFile(join(agentHome, "gentle-agents", "tasks", `${taskId}.json`), "utf8")) as {
			task?: { sessionPath?: unknown };
		};
		const path = record?.task?.sessionPath;
		return typeof path === "string" && path.length > 0 ? path : null;
	} catch {
		return undefined;
	}
}

/**
 * Read at most `size` bytes from the start of an open file and decode them as
 * UTF-8. The caller's `fstat`-ed size bounds the buffer, so a child still
 * writing after the open cannot make this read more than the cap allowed.
 */
async function readBoundedText(handle: FileHandle, size: number): Promise<string> {
	const buffer = Buffer.allocUnsafe(size);
	let read = 0;
	while (read < size) {
		const { bytesRead } = await handle.read(buffer, read, size - read, read);
		if (bytesRead <= 0) break;
		read += bytesRead;
	}
	return buffer.subarray(0, read).toString("utf8");
}

/**
 * Read-only, plus non-blocking where the platform has it. The non-blocking bit
 * is what makes a fifo safe to open: `open` on a fifo nobody writes to waits
 * for a writer to appear, which is exactly the hang the regular-file gate is
 * there to prevent. For a regular file it changes nothing about the read.
 */
const SESSION_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/**
 * Read one session file under the shared byte cap, judging the file that is
 * actually read rather than the path sampled earlier.
 *
 * Stat'ing the path and opening it afterwards leaves a window in which the
 * name can be replaced — by a fifo, say — and `open` would then block on a
 * writer that never comes, reintroducing the hang the regular-file check
 * exists to prevent. So this opens the path non-blocking and `fstat`s that
 * same handle: the kind, the size and the bytes all describe one file, and a
 * fifo answers `undefined` instead of waiting. Opening still has to be
 * best-effort, so the handle is closed on every path, close failures included.
 */
async function readCappedSessionFile(path: string): Promise<string | undefined> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(path, SESSION_OPEN_FLAGS);
		const info = await handle.stat();
		// A directory, socket or device named by a malformed record is skipped
		// instead of read; no second look at the path is needed or wanted.
		if (!info.isFile()) return undefined;
		// Above the cap the file is not a session log this extension can honestly
		// join: no timing beats buffering megabytes to find a few assistant lines.
		if (info.size > MAX_READ_BYTES) return undefined;
		return await readBoundedText(handle, info.size);
	} catch {
		return undefined;
	} finally {
		// A close that fails must not turn a skipped file into a thrown read.
		await handle?.close().catch(() => {});
	}
}

/** Knobs for one timing read. */
export interface ChildTimingReadOptions {
	/**
	 * Runs once the session path is resolved and immediately before it is
	 * opened. A path is only a name: what it pointed at when the task record was
	 * written may already be something else by then. Tests use this hook to put
	 * a change in that gap on purpose.
	 */
	beforeOpen?: (path: string) => void | Promise<void>;
}

/**
 * Read one settled child's generation timing by joining its task record with
 * its session JSONL. Returns undefined when the record, the session file, or
 * the timing itself is missing — an untimed child, never a guess. Unsafe task
 * ids never touch the filesystem, and a `sessionPath` that is not a regular
 * file (or is larger than the shared read cap) is skipped unread instead of
 * buffered whole, judged on the handle that was opened.
 */
export async function readChildTiming(
	agentHome: string,
	taskId: string,
	options: ChildTimingReadOptions = {},
): Promise<ChildTiming | undefined> {
	const sessionPath = await readTaskSessionPath(agentHome, taskId);
	if (typeof sessionPath !== "string") return undefined;
	await options.beforeOpen?.(sessionPath);
	const text = await readCappedSessionFile(sessionPath);
	if (text === undefined) return undefined;
	const timing = parseTimedMessages(text);
	return timing.generationMs > 0 && timing.timedOutput > 0 ? timing : undefined;
}

/** Bounded settle-race retry: the host writes the task record right after the metrics event. */
const TIMING_READ_ATTEMPTS = 10;
const TIMING_RETRY_MS = 150;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Knobs for the settle-time read retry. Tests inject a sleep to stay off the clock. */
export interface TimingRetryOptions {
	/** Read attempts; 1 disables retrying (the backfill path: nothing left to race). */
	retries?: number;
	/** Injectable sleep for tests. */
	sleep?: (ms: number) => Promise<void>;
}

/**
 * `readChildTiming` with a bounded retry: at settle time the task record (and
 * its `sessionPath`) may land on disk a beat after the metrics event, so a
 * single read would spuriously drop timing for fast children. The retry is
 * stat-gated: when the session file exists and is unchanged since the last
 * empty read, no later attempt can find new timing in it, so the loop stops
 * instead of burning the remaining budget. Impossible task ids never sleep.
 * Missing timing after all attempts degrades to an untimed child — never a
 * guess.
 */
export async function readChildTimingRetried(
	agentHome: string,
	taskId: string,
	options: TimingRetryOptions = {},
): Promise<ChildTiming | undefined> {
	if (!isSafeTaskId(taskId)) return undefined;
	const sleep = options.sleep ?? defaultSleep;
	const retries = Math.max(1, Math.floor(options.retries ?? TIMING_READ_ATTEMPTS));
	let lastStat: { size: number; mtimeMs: number } | undefined;
	for (let attempt = 0; attempt < retries; attempt += 1) {
		const timing = await readChildTiming(agentHome, taskId);
		if (timing) return timing;
		if (attempt + 1 >= retries) return undefined;
		// Stat-gate: if the session file has not changed since the last empty
		// read, no amount of retrying will find new timing in it.
		const sessionPath = await readTaskSessionPath(agentHome, taskId);
		if (typeof sessionPath === "string") {
			try {
				const info = await stat(sessionPath);
				const key = { size: info.size, mtimeMs: info.mtimeMs };
				if (lastStat && lastStat.size === key.size && lastStat.mtimeMs === key.mtimeMs) return undefined;
				lastStat = key;
			} catch {
				// File not there yet: keep retrying until the record or file lands.
			}
		}
		await sleep(TIMING_RETRY_MS);
	}
	return undefined;
}

/**
 * Resolve one child's session path from its task record. The launch record is
 * written to disk immediately at launch (#1741), but `sessionPath` may only
 * be resolved on a later write, so callers retry while the child runs.
 * Returns undefined on a missing/unreadable record, null when the record
 * exists but names no session yet, and the path otherwise.
 */
export async function readChildSessionPath(agentHome: string, taskId: string): Promise<string | null | undefined> {
	return readTaskSessionPath(agentHome, taskId);
}
