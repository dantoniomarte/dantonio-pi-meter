import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, statSync, truncateSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LiveChildTails, parseTimedLine } from "../extensions/child-live.ts";
import { renderLine } from "../extensions/format.ts";

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function assistantLine(output: number, durationMs: number): string {
	return JSON.stringify({
		type: "message",
		message: { role: "assistant", content: [], usage: { output }, durationMs, stopReason: "stop" },
	});
}

// --- per-line extraction -----------------------------------------------------

test("parseTimedLine extracts timed assistant entries only", () => {
	assert.deepEqual(parseTimedLine(assistantLine(100, 2_000)), { output: 100, durationMs: 2_000 });
	assert.equal(parseTimedLine(JSON.stringify({ type: "message", message: { role: "user", content: "hi" } })), undefined);
	assert.equal(parseTimedLine(JSON.stringify({ type: "message", message: { role: "assistant", usage: { output: 80 } } })), undefined); // legacy
	assert.equal(parseTimedLine("not json"), undefined);
	assert.equal(parseTimedLine(""), undefined);
});

// --- incremental tail ----------------------------------------------------------

function tempSession(): { dir: string; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-meter-tail-"));
	const path = join(dir, "child.jsonl");
	writeFileSync(path, "", "utf8");
	return { dir, path };
}

test("the tail counts only lines appended since the last tick", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		let resolved = 0;
		tails.track("t1", async () => {
			resolved += 1;
			return path;
		});
		appendFileSync(path, assistantLine(100, 2_000) + "\n", "utf8");
		assert.equal(await tails.tick(), true); // first message seen
		assert.equal(tails.rate(), 50); // 100 tokens / 2 s
		appendFileSync(path, assistantLine(50, 1_000) + "\n", "utf8");
		assert.equal(await tails.tick(), true);
		// Rolling window covers both messages: 150 / 3 s.
		assert.equal(tails.rate(), 50);
		assert.ok(resolved >= 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attaching to a long child reads only the tail and still counts its latest messages", async () => {
	const { dir, path } = tempSession();
	try {
		// An old, heavy message at the top of the history: a first attach that
		// replayed the whole file would push it into the rolling window and the
		// aggregate rate would blow up.
		const head = assistantLine(1_000_000, 1_000) + "\n";
		const padding = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(1024) } }) + "\n";
		const history = padding.repeat(80); // ~85 KiB of conversation before the tail
		appendFileSync(path, head + history + assistantLine(300, 1_000) + "\n" + assistantLine(100, 1_000) + "\n", "utf8");
		const size = statSync(path).size;
		assert.ok(size > 64 * 1024, `the fixture must be larger than the first-attach window: ${size}`);

		const positions: number[] = [];
		let bytesRead = 0;
		const tails = new LiveChildTails({
			openFile: async (file) => {
				const handle = await open(file, "r");
				return {
					stat: () => handle.stat(),
					read: async (buffer, offset, length, position) => {
						positions.push(position);
						const result = await handle.read(buffer, offset, length, position);
						bytesRead += result.bytesRead;
						return result;
					},
					close: () => handle.close(),
				};
			},
		});
		tails.track("t1", async () => path);
		assert.equal(await tails.tick(), true);
		assert.ok(positions[0] >= size - 64 * 1024, `the first read starts in the last 64 KiB, not at ${positions[0]}`);
		assert.ok(bytesRead <= 64 * 1024, `the first attach read ${bytesRead} bytes of a ${size}-byte history`);
		// Only the two newest messages are windowed: 400 tokens over 2 s.
		assert.equal(tails.rate(), 200);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a tick without new lines reports no change and keeps the rate", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		tails.track("t1", async () => path);
		appendFileSync(path, assistantLine(100, 2_000) + "\n", "utf8");
		await tails.tick();
		const rate = tails.rate();
		assert.equal(await tails.tick(), false); // nothing new
		assert.equal(tails.rate(), rate);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a partial line is held until its newline arrives", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		tails.track("t1", async () => path);
		const full = assistantLine(100, 2_000) + "\n";
		appendFileSync(path, full.slice(0, 20), "utf8");
		assert.equal(await tails.tick(), false); // incomplete JSON line: held
		assert.equal(tails.rate(), undefined);
		appendFileSync(path, full.slice(20), "utf8");
		assert.equal(await tails.tick(), true); // now complete
		assert.equal(tails.rate(), 50);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a multi-byte character split across reads is not corrupted", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		tails.track("t1", async () => path);
		const line = JSON.stringify({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "🙂 done" }], usage: { output: 100 }, durationMs: 2_000, stopReason: "stop" },
		}) + "\n";
		const bytes = Buffer.from(line, "utf8");
		// Cut inside the 4-byte emoji: its first two bytes end the first chunk,
		// so the tail holds undecoded bytes, never a half-decoded character.
		const emojiStart = bytes.indexOf(Buffer.from("🙂", "utf8"));
		assert.ok(emojiStart > 0);
		const cut = emojiStart + 2;
		appendFileSync(path, bytes.subarray(0, cut));
		assert.equal(await tails.tick(), false); // incomplete line: held, not parsed
		assert.equal(tails.rate(), undefined);
		appendFileSync(path, bytes.subarray(cut));
		assert.equal(await tails.tick(), true); // whole character arrives, line parses
		assert.equal(tails.rate(), 50); // 100 tokens / 2 s, nothing silently dropped
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a truncated file resets the tail instead of reading garbage", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		tails.track("t1", async () => path);
		appendFileSync(path, assistantLine(100, 2_000) + "\n", "utf8");
		await tails.tick();
		truncateSync(path, 0);
		appendFileSync(path, assistantLine(60, 3_000) + "\n", "utf8");
		assert.equal(await tails.tick(), true);
		assert.equal(tails.rate(), 20); // recounted from the reset file only
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- overlapping ticks (re-entrancy) ------------------------------------------

test("a tick that starts while the previous read is still pending reads nothing", async () => {
	const { dir, path } = tempSession();
	try {
		// Three timed messages with distinct rates, so a duplicated window changes
		// the aggregate and the window stays observable through rate().
		appendFileSync(path, assistantLine(1_000, 1_000) + "\n", "utf8");
		appendFileSync(path, assistantLine(100, 1_000) + "\n", "utf8");
		appendFileSync(path, assistantLine(100, 1_000) + "\n", "utf8");

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let readEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			readEntered = resolve;
		});
		let opens = 0;
		let reads = 0;
		const tails = new LiveChildTails({
			openFile: async (file) => {
				opens += 1;
				const handle = await open(file, "r");
				return {
					stat: () => handle.stat(),
					read: async (buffer, offset, length, position) => {
						reads += 1;
						// Hold the first read open, so the second tick provably starts
						// while the first one is still reading the same offset.
						if (reads === 1) {
							readEntered();
							await gate;
						}
						return handle.read(buffer, offset, length, position);
					},
					close: () => handle.close(),
				};
			},
		});
		tails.track("t1", async () => path);
		const first = tails.tick();
		await entered;
		// The meter fires ticks without awaiting them: this beat lands while the
		// first tick is still reading.
		const second = tails.tick();
		assert.equal(await second, false, "the beat that overlaps a pending read counts nothing");
		assert.equal(opens, 1, "the pending tick's file is not opened a second time");
		assert.equal(reads, 1, "the overlapping beat reads no tail at all");
		release();
		assert.equal(await first, true, "the pending tick still counts its lines");
		// Window and offset as from a single tick over the same bytes: 1200 tokens
		// over 3 s (400 tok/s), never the duplicated 1400 tokens over 5 s (280).
		assert.equal(tails.rate(), 400);
		// The offset advanced once, not twice: a beat with no new bytes is a no-op.
		assert.equal(await tails.tick(), false);
		// A skipped beat leaves nothing behind: the next tick reads the new bytes.
		appendFileSync(path, assistantLine(600, 1_000) + "\n", "utf8");
		assert.equal(await tails.tick(), true);
		assert.equal(tails.rate(), 450); // 1800 tokens over 4 s
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed read does not leave the in-flight guard latched", async () => {
	const { dir, path } = tempSession();
	try {
		appendFileSync(path, assistantLine(100, 2_000) + "\n", "utf8");
		let opens = 0;
		const tails = new LiveChildTails({
			openFile: async (file) => {
				opens += 1;
				if (opens === 1) throw new Error("EBUSY");
				return open(file, "r");
			},
		});
		tails.track("t1", async () => path);
		assert.equal(await tails.tick(), false); // the failed beat counts nothing
		assert.equal(await tails.tick(), true); // and the next beat still reads
		assert.equal(tails.rate(), 50);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a read that never settles stalls only its own child", async () => {
	const { dir: stalledDir, path: stalledPath } = tempSession();
	const { dir: freshDir, path: freshPath } = tempSession();
	try {
		appendFileSync(stalledPath, assistantLine(100, 2_000) + "\n", "utf8");
		appendFileSync(freshPath, assistantLine(300, 1_000) + "\n", "utf8");
		let release!: () => void;
		const hung = new Promise<void>((resolve) => {
			release = resolve;
		});
		let readEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			readEntered = resolve;
		});
		let stalledReads = 0;
		const tails = new LiveChildTails({
			openFile: async (file) => {
				const handle = await open(file, "r");
				if (file !== stalledPath) return handle;
				return {
					stat: () => handle.stat(),
					read: async (buffer, offset, length, position) => {
						stalledReads += 1;
						readEntered();
						// A hung FUSE/NFS-style handle: this read never settles, so the
						// tick that owns it never returns on its own.
						await hung;
						return handle.read(buffer, offset, length, position);
					},
					close: () => handle.close(),
				};
			},
		});
		tails.track("stalled", async () => stalledPath);
		tails.track("fresh", async () => freshPath);
		const stalledTick = tails.tick();
		await entered; // the stalled child's read is provably in flight
		// The meter keeps its 250 ms beat going: the next one must still read
		// every child that is not the one holding a stuck handle.
		assert.equal(await tails.tick(), true, "the next beat reads the other child");
		assert.equal(tails.rate(), 300, "the rate counts the readable child alone");
		assert.equal(stalledReads, 1, "the stalled child is never read twice");
		release(); // the slow read lands; the child is still tracked, so it counts
		assert.equal(await stalledTick, true, "the slow read reports its own line");
		// 400 tokens over 3 s: the slow line entered the window exactly once, and
		// the readable child's line was never counted by two overlapping runs.
		assert.equal(Math.round(tails.rate()!), 133);
	} finally {
		rmSync(stalledDir, { recursive: true, force: true });
		rmSync(freshDir, { recursive: true, force: true });
	}
});

test("untracking a child whose read never settles frees the next beat", async () => {
	const { dir: stalledDir, path: stalledPath } = tempSession();
	const { dir: freshDir, path: freshPath } = tempSession();
	try {
		appendFileSync(stalledPath, assistantLine(100, 2_000) + "\n", "utf8");
		appendFileSync(freshPath, assistantLine(300, 1_000) + "\n", "utf8");
		let release!: () => void;
		const hung = new Promise<void>((resolve) => {
			release = resolve;
		});
		let readEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			readEntered = resolve;
		});
		let stalledReads = 0;
		const tails = new LiveChildTails({
			openFile: async (file) => {
				const handle = await open(file, "r");
				if (file !== stalledPath) return handle;
				return {
					stat: () => handle.stat(),
					read: async (buffer, offset, length, position) => {
						stalledReads += 1;
						readEntered();
						await hung;
						return handle.read(buffer, offset, length, position);
					},
					close: () => handle.close(),
				};
			},
		});
		tails.track("stalled", async () => stalledPath);
		const stalledTick = tails.tick();
		await entered; // the stalled child's read is provably in flight
		// The child ends while its handle is stuck: dropping it must release the
		// line, so the child tracked after it is read on the very next beat.
		tails.untrack("stalled");
		tails.track("fresh", async () => freshPath);
		assert.equal(await tails.tick(), true, "the next beat reads the newly tracked child");
		assert.equal(tails.rate(), 300, "the rate reflects the new child alone");
		assert.equal(stalledReads, 1, "the dropped child is never read again");
		release();
		assert.equal(await stalledTick, false, "the abandoned beat counts nothing");
		assert.equal(tails.rate(), 300, "and it cannot change the rate when it lands");
	} finally {
		rmSync(stalledDir, { recursive: true, force: true });
		rmSync(freshDir, { recursive: true, force: true });
	}
});

test("a read that settles after its child was re-tracked changes nothing", async () => {
	const { dir, path } = tempSession();
	try {
		appendFileSync(path, assistantLine(100, 2_000) + "\n", "utf8");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let readEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			readEntered = resolve;
		});
		let reads = 0;
		const tails = new LiveChildTails({
			openFile: async (file) => {
				const handle = await open(file, "r");
				return {
					stat: () => handle.stat(),
					read: async (buffer, offset, length, position) => {
						reads += 1;
						// Hold the first read, so a beat can run while it is in flight.
						if (reads === 1) {
							readEntered();
							await gate;
						}
						return handle.read(buffer, offset, length, position);
					},
					close: () => handle.close(),
				};
			},
		});
		tails.track("t1", async () => path);
		const stalled = tails.tick();
		await entered;
		// Re-track: the held read now belongs to a tail nobody holds, and the
		// child starts over from offset 0.
		tails.untrack("t1");
		tails.track("t1", async () => path);
		assert.equal(await tails.tick(), true, "the fresh tail reads the file from the start");
		assert.equal(tails.rate(), 50, "the line is counted once: 100 tokens / 2 s");
		release(); // the abandoned read finally lands
		assert.equal(await stalled, false, "the abandoned beat counts nothing");
		assert.equal(tails.rate(), 50, "the late read does not push its line again");
		// The offset advanced once, from the fresh tail's read: a line appended
		// now is counted exactly once, so no byte was skipped or read twice.
		appendFileSync(path, assistantLine(50, 1_000) + "\n", "utf8");
		assert.equal(await tails.tick(), true);
		assert.equal(tails.rate(), 50); // 150 tokens / 3 s
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- window, aggregation, lifecycle -------------------------------------------

test("the rate window keeps only the last five timed messages", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		tails.track("t1", async () => path);
		const lines = [
			assistantLine(10_000, 1_000), // old, heavy, slow: must fall off
			assistantLine(100, 1_000),
			assistantLine(100, 1_000),
			assistantLine(100, 1_000),
			assistantLine(100, 1_000),
			assistantLine(100, 1_000),
		];
		for (const line of lines) {
			appendFileSync(path, line + "\n", "utf8");
			await tails.tick();
		}
		// Window = last five uniform messages: 500 tokens / 5 s.
		assert.equal(tails.rate(), 100);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rates from several running children aggregate over summed units", async () => {
	const { dir: d1, path: p1 } = tempSession();
	const { dir: d2, path: p2 } = tempSession();
	try {
		const tails = new LiveChildTails();
		tails.track("t1", async () => p1);
		tails.track("t2", async () => p2);
		appendFileSync(p1, assistantLine(100, 2_000) + "\n", "utf8"); // 50 tok/s
		appendFileSync(p2, assistantLine(300, 1_000) + "\n", "utf8"); // 300 tok/s
		await tails.tick();
		// 400 tokens / 3 s — never the mean of the rates.
		assert.equal(Math.round(tails.rate()!), 133);
	} finally {
		rmSync(d1, { recursive: true, force: true });
		rmSync(d2, { recursive: true, force: true });
	}
});

test("an unresolved session path retries bounded, then degrades off", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		let attempts = 0;
		tails.track("t1", async () => {
			attempts += 1;
			return attempts >= 3 ? path : null; // record not ready at first
		});
		appendFileSync(path, assistantLine(100, 2_000) + "\n", "utf8");
		await tails.tick(); // attempt 1: null
		await tails.tick(); // attempt 2: null
		assert.equal(tails.rate(), undefined);
		await tails.tick(); // attempt 3: resolved, message counted
		assert.equal(tails.rate(), 50);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("untrack drops a child's rate; idle tails report nothing", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		tails.track("t1", async () => path);
		appendFileSync(path, assistantLine(100, 2_000) + "\n", "utf8");
		await tails.tick();
		assert.ok(tails.rate() !== undefined);
		tails.untrack("t1");
		assert.equal(tails.rate(), undefined);
		assert.equal(await tails.tick(), false); // nothing tracked: no-op
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a child whose file vanishes stops contributing without crashing", async () => {
	const { dir, path } = tempSession();
	try {
		const tails = new LiveChildTails();
		tails.track("t1", async () => path);
		appendFileSync(path, assistantLine(100, 2_000) + "\n", "utf8");
		await tails.tick();
		rmSync(path, { force: true });
		await Promise.resolve();
		assert.equal(await tails.tick(), false); // read error swallowed
		assert.equal(tails.rate(), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// --- rendering ---------------------------------------------------------------

test("renderLine shows the live child rate as its own segment", () => {
	const line = renderLine({ totals: zero, subagents: 1, childLive: 55.4 });
	assert.match(line, /sa 55\.4 tok\/s/);
	// Absent when no child is streaming: never a fake rate.
	const idle = renderLine({ totals: zero, subagents: 1 });
	assert.equal(idle.includes("sa "), false);
});
