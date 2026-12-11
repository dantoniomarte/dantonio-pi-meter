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
 * JSONL is read under a cap: it is stat'ed first, skipped when it is not a
 * regular file or larger than the shared read cap, and then read no further
 * than its stat'ed size. The task record is the host's own small join file.
 */

import { open, readFile, stat } from "node:fs/promises";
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
 * Read at most `size` bytes from the start of a file and decode them as UTF-8.
 * The stat'ed size bounds the buffer, so a child still writing after the stat
 * cannot make this read more than the cap already allowed.
 */
async function readBoundedText(path: string, size: number): Promise<string> {
	const handle = await open(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(size);
		let read = 0;
		while (read < size) {
			const { bytesRead } = await handle.read(buffer, read, size - read, read);
			if (bytesRead <= 0) break;
			read += bytesRead;
		}
		return buffer.subarray(0, read).toString("utf8");
	} finally {
		await handle.close();
	}
}

/**
 * Read one settled child's generation timing by joining its task record with
 * its session JSONL. Returns undefined when the record, the session file, or
 * the timing itself is missing — an untimed child, never a guess. Unsafe task
 * ids never touch the filesystem, and a `sessionPath` that is not a regular
 * file (or is larger than the shared read cap) is skipped unread instead of
 * buffered whole.
 */
export async function readChildTiming(agentHome: string, taskId: string): Promise<ChildTiming | undefined> {
	const sessionPath = await readTaskSessionPath(agentHome, taskId);
	if (typeof sessionPath !== "string") return undefined;
	let size: number;
	try {
		const info = await stat(sessionPath);
		// A directory, socket or device named by a malformed record is skipped
		// instead of opened: a fifo would block the reader, not fail it.
		if (!info.isFile()) return undefined;
		size = info.size;
	} catch {
		return undefined;
	}
	// Above the cap the file is not a session log this extension can honestly
	// join: no timing beats buffering megabytes to find a few assistant lines.
	if (size > MAX_READ_BYTES) return undefined;
	let text: string;
	try {
		text = await readBoundedText(sessionPath, size);
	} catch {
		return undefined;
	}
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
