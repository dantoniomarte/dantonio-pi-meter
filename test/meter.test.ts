import assert from "node:assert/strict";
import test from "node:test";
import { compact, formatRate, renderLine, type MeterView, type Usage } from "../extensions/format.ts";
import {
	applyChildSnapshot,
	AVG_TIMING_TYPE,
	CHILD_SNAPSHOT_TYPE,
	createState,
	dropChild,
	endParentResponse,
	foldChildEntries,
	foldEntries,
	foldTimingEntries,
	noteChild,
	noteDelta,
	rates,
	totals,
} from "../extensions/state.ts";

const zero: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

test("compact keeps the line short and stable", () => {
	assert.equal(compact(0), "0");
	assert.equal(compact(999), "999");
	// The documented boundary: below 1,000 the plain integer is passed through
	// untruncated, so a value just under the edge must not round up to "1000".
	assert.equal(compact(999.6), "999");
	assert.equal(compact(1_000), "1k");
	assert.equal(compact(1_234), "1.2k");
	assert.equal(compact(12_000), "12k");
	assert.equal(compact(12_300_000), "12.3M");
});

test("renderLine shows in as the full prompt volume, like /session-info", () => {
	// 12,400 uncached + 80,000 cached + 1,200 written = 93,600 prompt tokens.
	const line = renderLine({
		totals: { input: 12_400, output: 3_100, cacheRead: 80_000, cacheWrite: 1_200 },
		subagents: 2,
		live: 42,
		average: 31.2,
	});
	assert.equal(line.includes("\n"), false);
	assert.match(line, /in 93\.6k/);
	assert.match(line, /out 3\.1k/);
	assert.match(line, /cacheR 80k/);
	assert.match(line, /cacheW 1\.2k/);
	assert.match(line, /42 tok\/s/);
	assert.match(line, /avg 31\.2/);
	assert.match(line, /\+2 sa/);
});

test("in reconciles with the real session's /session-info Input", () => {
	// Session 01a1867c: uncached 24,455,696 + cached 140,414,720 + written 0
	// must render as the Input the session-info panel prints.
	const line = renderLine({
		totals: { input: 24_455_696, output: 297_856, cacheRead: 140_414_720, cacheWrite: 0 },
		subagents: 0,
	});
	assert.match(line, /in 164\.9M/);
	assert.match(line, /out 297\.9k/);
	assert.match(line, /cacheR 140\.4M/);
});

test("idle line uses a dash instead of a fake zero rate", () => {
	assert.equal(formatRate(undefined), "–");
	const line = renderLine({ totals: zero, subagents: 0 });
	assert.match(line, /– tok\/s · avg –/);
	assert.equal(line.includes("+"), false);
});

test("a live rate that rounds to zero renders the dash, never a fake 0", () => {
	// A running child decoding below ~0.05 tok/s is measurable but does not
	// round to a printable magnitude: the dash is honest, "0 tok/s" is a lie.
	assert.equal(formatRate(0.04), "–");
	assert.equal(formatRate(0.01), "–");
	assert.equal(formatRate(0), "–");
	assert.equal(formatRate(0.06), "0.1"); // above the display threshold: shown
});

test("parent usage and generation time produce the session average", () => {
	const state = createState();
	noteDelta(state, 400, 1_000);
	endParentResponse(state, { input: 1000, output: 100, cacheRead: 50, cacheWrite: 10 }, 3_000);
	assert.equal(state.parent.output, 100);
	assert.equal(state.generationMs, 2_000);
	assert.equal(rates(state, 9_000).average, 50);
	assert.equal(rates(state, 9_000).live, undefined);
});

test("live rate uses streamed characters only while a response is open", () => {
	const state = createState();
	noteDelta(state, 800, 1_000);
	const live = rates(state, 2_000).live;
	assert.ok(live && live > 0);
	endParentResponse(state, { output: 10 }, 2_000);
	assert.equal(rates(state, 5_000).live, undefined);
});

test("a stream that ends without usage adds no generation time", () => {
	const state = createState();
	noteDelta(state, 400, 1_000);
	endParentResponse(state, undefined, 2_000); // 1 s stream, no reported usage
	assert.equal(state.generationMs, 0);
	assert.equal(state.timedOutput, 0);
	assert.equal(rates(state, 0).average, undefined);

	// An aborted turn may still report usage with zero output. Zero tokens
	// means there is no generation time to average over, so none is kept.
	const aborted = createState();
	noteDelta(aborted, 400, 1_000);
	endParentResponse(aborted, { output: 0 }, 2_000);
	assert.equal(aborted.generationMs, 0);
	assert.equal(aborted.timedOutput, 0);
});

test("a stream with output still adds generation time and timed output", () => {
	const state = createState();
	noteDelta(state, 400, 1_000);
	endParentResponse(state, { output: 25 }, 2_000); // 1 s / 25 tokens
	assert.equal(state.generationMs, 1_000);
	assert.equal(state.timedOutput, 25);
	assert.equal(rates(state, 0).average, 25);
});

function childEvent(taskId: string, tokens: Record<string, unknown>): { taskId: string; responses: unknown[] } {
	return { taskId, responses: [{ tokens }] };
}

test("a repeated child snapshot replaces the stored one instead of skipping", () => {
	const state = createState();
	const first = childEvent("task-1", {
		input: { state: "reported", value: 500 },
		output: { state: "reported", value: 40 },
		cacheRead: { state: "unavailable" },
		cacheWrite: { state: "reported", value: 8 },
	});
	assert.equal(noteChild(state, first), true);
	assert.equal(noteChild(state, first), false); // identical re-delivery: nothing changed
	assert.deepEqual(totals(state), { input: 500, output: 40, cacheRead: 0, cacheWrite: 8 });
	assert.equal(state.subagents, 1);

	const second = childEvent("task-1", {
		input: { state: "reported", value: 900 },
		output: { state: "reported", value: 60 },
		cacheRead: { state: "reported", value: 1000 },
		cacheWrite: { state: "unavailable" },
	});
	assert.equal(noteChild(state, second), true); // fresher snapshot wins
	assert.deepEqual(totals(state), { input: 900, output: 60, cacheRead: 1000, cacheWrite: 0 });
	assert.equal(state.subagents, 1);
});

test("a timing-only re-delivery is reported as a change", () => {
	const state = createState();
	const event = childEvent("task-1", { output: { state: "reported", value: 40 } });
	assert.equal(noteChild(state, event), true); // first delivery: tokens only
	assert.equal(state.childTimingMs, 0);
	// The disk join resolves on a later delivery with identical tokens. The
	// timing is new, so the delivery must report a change or the caller never
	// persists the snapshot and the timing is lost on resume.
	assert.equal(noteChild(state, event, undefined, undefined, { generationMs: 3_000, timedOutput: 40 }), true);
	assert.equal(state.childTimingMs, 3_000);
	assert.equal(state.childTimedOutput, 40);
	// Identical re-delivery with identical timing still changes nothing.
	assert.equal(noteChild(state, event, undefined, undefined, { generationMs: 3_000, timedOutput: 40 }), false);
});

test("clearing a stored child timing is reported as a change", () => {
	const state = createState();
	const event = childEvent("task-1", { output: { state: "reported", value: 40 } });
	assert.equal(noteChild(state, event, undefined, undefined, { generationMs: 3_000, timedOutput: 40 }), true);
	// Same tokens, degenerate timing: the stored timing is replaced by none,
	// which is a real change the caller must persist too.
	assert.equal(noteChild(state, event), true);
	assert.equal(state.childTimingMs, 0);
	assert.equal(state.childTimedOutput, 0);
});

test("malformed or empty child snapshots are ignored", () => {
	const state = createState();
	assert.equal(noteChild(state, { taskId: "" }), false);
	assert.equal(noteChild(state, null), false);
	assert.equal(noteChild(state, childEvent("task-x", {
		input: { state: "unavailable" },
		output: { state: "unavailable" },
		cacheRead: { state: "unavailable" },
		cacheWrite: { state: "unavailable" },
	})), false);
	assert.equal(state.subagents, 0);
	assert.deepEqual(totals(state), zero);
});

test("a second task folds alongside the first", () => {
	const state = createState();
	noteChild(state, childEvent("task-1", { input: { state: "reported", value: 100 } }));
	noteChild(state, childEvent("task-2", { output: { state: "reported", value: 20 } }));
	assert.equal(state.subagents, 2);
	assert.deepEqual(totals(state), { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 });
});

test("dropChild removes a revoked subagent from the totals", () => {
	const state = createState();
	noteChild(state, childEvent("task-1", { input: { state: "reported", value: 500 } }));
	noteChild(state, childEvent("task-2", { output: { state: "reported", value: 40 } }));
	assert.equal(dropChild(state, "task-1"), true);
	assert.deepEqual(totals(state), { input: 0, output: 40, cacheRead: 0, cacheWrite: 0 });
	assert.equal(state.subagents, 1);
	assert.equal(dropChild(state, "task-1"), false); // already gone
	assert.equal(dropChild(state, "never-seen"), false);
});

test("a child's wall time is kept per settled task", () => {
	const state = createState();
	// Task 1: 3,000 ms of wall time, 600 output tokens; task 2: 2,000 ms, 240.
	noteChild(state, childEvent("task-1", { output: { state: "reported", value: 600 } }), 5_000, 2_000);
	noteChild(state, childEvent("task-2", { output: { state: "reported", value: 240 } }), 4_000, 2_000);
	// Each task's window stays its own: settledAt minus its own launchedAt.
	assert.equal(state.childrenMs.get("task-1"), 3_000);
	assert.equal(state.childrenMs.get("task-2"), 2_000);
	assert.equal(totals(state).output, 840);
});

test("dropping a revoked task removes its wall time and tokens from the aggregates", () => {
	const state = createState();
	noteChild(state, childEvent("task-1", { output: { state: "reported", value: 600 } }), 5_000, 2_000);
	noteChild(state, childEvent("task-2", { output: { state: "reported", value: 240 } }), 4_000, 2_000);
	assert.equal(dropChild(state, "task-1"), true);
	assert.equal(state.childrenMs.has("task-1"), false);
	assert.equal(state.childrenMs.get("task-2"), 2_000);
	assert.equal(totals(state).output, 240);
});

test("a replacement snapshot replaces wall time instead of stacking it", () => {
	const state = createState();
	noteChild(state, childEvent("task-1", { output: { state: "reported", value: 600 } }), 5_000, 2_000);
	// Re-delivery with a fresh settledAt and more tokens: the stored window is
	// replaced, never summed onto the previous one (which would answer 6,000).
	noteChild(state, childEvent("task-1", { output: { state: "reported", value: 900 } }), 9_000, 6_000);
	assert.equal(state.childrenMs.get("task-1"), 3_000);
});

test("a degenerate window stores no wall time even when tokens arrive", () => {
	const state = createState();
	// A degenerate window (settle at launch, or settle before launch) stores no
	// time while the tokens still count.
	noteChild(state, childEvent("task-1", { output: { state: "reported", value: 600 } }), 5_000, 5_000);
	assert.equal(state.childrenMs.has("task-1"), false);
	noteChild(state, childEvent("task-2", { output: { state: "reported", value: 600 } }), 4_000, 5_000);
	assert.equal(state.childrenMs.has("task-2"), false);
	assert.equal(totals(state).output, 1_200);
});

test("MeterState no longer carries the write-only wall-time aggregate", () => {
	// Reported wall time used to be summed into a state field nothing read: the
	// line renders only the settled-task count, and each task's window lives in
	// childrenMs (which the persisted snapshot reads). Compile-time guard, so a
	// reintroduced aggregate fails tsc instead of quietly going write-only again.
	// @ts-expect-error subagentMs was removed from MeterState (Gitea issue #16 R2)
	const removed: number = createState().subagentMs;
	assert.equal(removed, undefined);
	// The public totals() shape is untouched by the removal.
	assert.deepEqual(Object.keys(totals(createState())).sort(), ["cacheRead", "cacheWrite", "input", "output"]);
});

test("renderLine shows the subagent count without a rate marker", () => {
	// A stale caller still carrying the removed subagentRate cannot reintroduce
	// "@14.2": the renderer ignores the field and the marker stays count-only.
	const stale = { totals: zero, subagents: 2, subagentRate: 14.2 } as MeterView;
	const line = renderLine(stale);
	assert.match(line, /\+2 sa$/);
	assert.equal(line.includes("@"), false);
});

test("MeterView no longer carries a subagent rate", () => {
	// Compile-time guard: the field is gone, so an object passing it is a type
	// error. The directive errors today (unused) and is consumed after the
	// removal, which keeps the removed field from creeping back.
	// @ts-expect-error subagentRate was removed from MeterView (issue #10)
	const view: MeterView = { totals: zero, subagents: 2, subagentRate: 14.2 };
	assert.equal(view.subagents, 2);
	assert.deepEqual(view.totals, zero);
});

test("the count-only marker renders the exact settled line", () => {
	// The whole line is asserted literally: a self-comparison passes even when
	// the renderer drops the marker, the separators or the dashes. Expected
	// string derived from format.ts: zero totals print as `0`, an unmeasurable
	// rate prints as the dash, and settled subagents as `+N sa`.
	const expected = "in 0 · out 0 · cacheR 0 · cacheW 0 · – tok/s · avg – · +2 sa";
	const view: MeterView = { totals: zero, subagents: 2 };
	assert.equal(renderLine(view), expected);
	// A distinct object with the same numbers renders the same line: the line is
	// a pure function of the view's values, never of its identity.
	assert.equal(renderLine({ totals: zero, subagents: 2 }), expected);
});

test("foldEntries seeds parent totals from a resumed session's entries", () => {
	const state = createState();
	const entries: unknown[] = [
		{ type: "session", id: "s1" },
		{ type: "model_change", provider: "example", modelId: "m" },
		{ type: "custom", customType: "gentle-agents.result" },
		{ type: "message", message: { role: "user", content: "hi" } },
		{ type: "message", message: { role: "assistant", usage: { input: 100, output: 10, cacheRead: 200, cacheWrite: 0 } } },
		{ type: "message", message: { role: "assistant", content: "no usage here" } },
		{ type: "usage", provider: "example", model: "m", usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0 } },
		{ type: "message", message: { role: "toolResult", usage: { input: 7, output: 0, cacheRead: 0, cacheWrite: 0 } } },
		{ type: "compaction", summary: "s", usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 } },
		{ type: "branch_summary", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } },
	];
	const folded = foldEntries(state, entries);
	assert.equal(folded, 5);
	assert.deepEqual(state.parent, { input: 116, output: 13, cacheRead: 200, cacheWrite: 0 });
	assert.equal(state.subagents, 0);
});

test("foldEntries tolerates malformed entries", () => {
	const state = createState();
	assert.equal(foldEntries(state, undefined as unknown as unknown[]), 0);
	assert.equal(foldEntries(state, [null, 42, "nope"] as unknown as unknown[]), 0);
	assert.deepEqual(state.parent, zero);
});

// --- persisted child snapshots -------------------------------------------

const CHILD_ENTRY = CHILD_SNAPSHOT_TYPE;

function childEntry(taskId: string, data: Record<string, unknown>): unknown {
	return { type: "custom", customType: CHILD_ENTRY, data: { taskId, ...data } };
}

function childUsageEvent(taskId: string, usage: Partial<Usage>): { taskId: string; responses: unknown[] } {
	const tokens: Record<string, unknown> = {};
	for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
		tokens[field] = usage[field] !== undefined ? { state: "reported", value: usage[field] } : { state: "unavailable" };
	}
	return { taskId, responses: [{ tokens }] };
}

test("foldChildEntries restores subagent snapshots from persisted entries", () => {
	const state = createState();
	const entries: unknown[] = [
		childEntry("t1", { input: 500, output: 40, cacheRead: 0, cacheWrite: 8 }),
		{ type: "custom", customType: "gentle-agents.result", data: {} }, // another extension's entry: ignored
		childEntry("t2", { output: 20, wallMs: 2_000 }),
	];
	assert.equal(foldChildEntries(state, entries), 2);
	assert.equal(state.subagents, 2);
	assert.deepEqual(totals(state), { input: 500, output: 60, cacheRead: 0, cacheWrite: 8 });
	assert.equal(state.childrenMs.get("t2"), 2_000);
});

test("foldEntries never touches child snapshot entries (no double counting)", () => {
	const state = createState();
	const entries: unknown[] = [childEntry("t1", { input: 500, output: 40 })];
	assert.equal(foldEntries(state, entries), 0);
	assert.equal(state.subagents, 0);
	assert.deepEqual(totals(state), zero);
});

test("foldChildEntries tolerates malformed or empty entries", () => {
	const state = createState();
	const entries: unknown[] = [
		null,
		42,
		{ type: "custom", customType: CHILD_ENTRY }, // no data at all
		childEntry("", { input: 100 }), // empty task id
		childEntry("t1", { input: 0, output: 0 }), // nothing reported
		childEntry("t1", { input: Number.NaN, output: -5 }), // not finite / not positive
		{ type: "message", message: { role: "assistant", usage: { input: 1 } } }, // wrong shape for child fold
	];
	assert.equal(foldChildEntries(state, entries), 0);
	assert.equal(state.subagents, 0);
	assert.deepEqual(totals(state), zero);
});

test("a persisted re-delivery replaces the stored snapshot like the bus one", () => {
	const state = createState();
	assert.equal(foldChildEntries(state, [childEntry("t1", { input: 500, output: 40 })]), 1);
	assert.equal(foldChildEntries(state, [childEntry("t1", { input: 900, output: 60, cacheRead: 1_000 })]), 1);
	assert.equal(state.subagents, 1);
	assert.deepEqual(totals(state), { input: 900, output: 60, cacheRead: 1_000, cacheWrite: 0 });
});

test("a persisted tombstone drops the child from the totals", () => {
	const state = createState();
	foldChildEntries(state, [
		childEntry("t1", { input: 500, output: 40 }),
		childEntry("t2", { output: 20 }),
	]);
	assert.equal(foldChildEntries(state, [childEntry("t1", { revoked: true })]), 1);
	assert.equal(state.subagents, 1);
	assert.deepEqual(totals(state), { input: 0, output: 20, cacheRead: 0, cacheWrite: 0 });
	assert.equal(dropChild(state, "t1"), false); // already gone
});

test("persisted wall time replaces instead of stacking", () => {
	const state = createState();
	foldChildEntries(state, [childEntry("t1", { output: 600, wallMs: 5_000 })]);
	foldChildEntries(state, [childEntry("t1", { output: 900, wallMs: 8_000 })]);
	assert.equal(state.childrenMs.get("t1"), 8_000);
});

test("parent fold and child fold compose without double counting", () => {
	const state = createState();
	const entries: unknown[] = [
		{ type: "message", message: { role: "assistant", usage: { input: 100, output: 10, cacheRead: 200, cacheWrite: 0 } } },
		childEntry("t1", { input: 500, output: 40 }),
	];
	foldEntries(state, entries);
	foldChildEntries(state, entries);
	assert.deepEqual(totals(state), { input: 600, output: 50, cacheRead: 200, cacheWrite: 0 });
});

test("applyChildSnapshot accepts the exact shape appendEntry persists", () => {
	const state = createState();
	assert.equal(applyChildSnapshot(state, { taskId: "t1", input: 500, output: 40, wallMs: 2_000 }), true);
	assert.deepEqual(totals(state), { input: 500, output: 40, cacheRead: 0, cacheWrite: 0 });
	assert.equal(state.childrenMs.get("t1"), 2_000);
	// The bus event path stays compatible: same semantics, derived fields.
	assert.equal(noteChild(state, childUsageEvent("t2", { input: 100, output: 5 })), true);
	assert.equal(state.subagents, 2);
});

// --- wall-time plausibility (clock-mix garbage) ---------------------------

test("implausible persisted wall time is dropped, tokens still count", () => {
	const state = createState();
	// Observed garbage from mixing Date.now() settle with a performance.now()
	// launch: epoch minus uptime ≈ 1.795e12 ms ("57 years" per task).
	assert.equal(applyChildSnapshot(state, { taskId: "t1", output: 600, wallMs: 1_795_437_201_732 }), true);
	assert.equal(state.subagents, 1);
	assert.deepEqual(totals(state), { input: 0, output: 600, cacheRead: 0, cacheWrite: 0 });
	assert.equal(state.childrenMs.has("t1"), false);
});

test("wall time up to one day stays plausible, beyond it is dropped", () => {
	const state = createState();
	assert.equal(applyChildSnapshot(state, { taskId: "t1", output: 600, wallMs: 86_400_000 }), true);
	assert.equal(state.childrenMs.get("t1"), 86_400_000);
	assert.equal(applyChildSnapshot(state, { taskId: "t2", output: 600, wallMs: 86_400_001 }), true);
	assert.equal(state.childrenMs.has("t2"), false);
});

// --- cumulative decode timing plausibility -------------------------------

test("cumulative decode timing may exceed a day and still counts", () => {
	const state = createState();
	// 30 hours of summed per-message decode time: legitimate for a long child
	// session, so it must not hit the one-day *wall-time* plausibility cap.
	assert.equal(applyChildSnapshot(state, { taskId: "t1", output: 600, timingMs: 108_000_000, timedOutput: 500 }), true);
	assert.equal(state.childTimingMs, 108_000_000);
	assert.equal(state.childTimedOutput, 500);
	// It participates in the combined average: 500 tokens over 30 h of decode.
	assert.equal(rates(state, 0).average, 500 / 108_000);
});

test("degenerate persisted decode timing is still dropped", () => {
	const state = createState();
	assert.equal(applyChildSnapshot(state, { taskId: "t1", output: 600, timingMs: Number.NaN, timedOutput: 500 }), true);
	assert.equal(state.childTimingMs, 0);
	assert.equal(applyChildSnapshot(state, { taskId: "t2", output: 600, timingMs: -5, timedOutput: 500 }), true);
	assert.equal(state.childTimingMs, 0);
	// Past the one-year ceiling: garbage, not a session's decode time.
	assert.equal(applyChildSnapshot(state, { taskId: "t3", output: 600, timingMs: 365 * 86_400_000 + 1, timedOutput: 500 }), true);
	assert.equal(state.childTimingMs, 0);
	assert.equal(state.childTimedOutput, 0);
});

// --- average timing persistence -------------------------------------------

function timingEntry(generationMs: number, timedOutput: number): unknown {
	return { type: "custom", customType: AVG_TIMING_TYPE, data: { generationMs, timedOutput } };
}

test("average timing restores across resume from cumulative entries", () => {
	const state = createState();
	noteDelta(state, 400, 1_000);
	endParentResponse(state, { output: 100 }, 3_000); // 2,000 ms / 100 tokens

	// A resumed session folds the token totals and the cumulative timing.
	const resumed = createState();
	foldEntries(resumed, [{ type: "message", message: { role: "assistant", usage: { output: 100 } } }]);
	assert.equal(foldTimingEntries(resumed, [timingEntry(2_000, 100)]), 1);
	assert.equal(rates(resumed, 0).average, 50);
});

test("the last timing entry wins and re-folding replaces instead of stacking", () => {
	const state = createState();
	const entries = [timingEntry(2_000, 100), timingEntry(4_000, 220)];
	assert.equal(foldTimingEntries(state, entries), 2);
	assert.equal(state.generationMs, 4_000);
	assert.equal(state.timedOutput, 220);
	// A re-fired session_start folds the same entries again: replace, not add.
	foldTimingEntries(state, entries);
	assert.equal(state.generationMs, 4_000);
	assert.equal(state.timedOutput, 220);
});

test("responses after resume extend the restored average", () => {
	const state = createState();
	foldTimingEntries(state, [timingEntry(2_000, 100)]);
	noteDelta(state, 200, 10_000);
	endParentResponse(state, { output: 50 }, 11_000); // 1,000 ms / 50 tokens
	assert.equal(state.generationMs, 3_000);
	assert.equal(rates(state, 0).average, 50);
});

test("malformed timing entries are ignored", () => {
	const state = createState();
	assert.equal(
		foldTimingEntries(state, [
			null,
			42,
			{ type: "custom", customType: AVG_TIMING_TYPE }, // no data at all
			{ type: "custom", customType: AVG_TIMING_TYPE, data: { generationMs: Number.NaN, timedOutput: 1 } },
			{ type: "custom", customType: AVG_TIMING_TYPE, data: { generationMs: -5, timedOutput: 1 } },
			{ type: "custom", customType: "gentle-agents.result", data: { generationMs: 9, timedOutput: 9 } }, // foreign
		]),
		0,
	);
	assert.equal(state.generationMs, 0);
	assert.equal(state.timedOutput, 0);
});
