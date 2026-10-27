import assert from "node:assert/strict";
import test from "node:test";
import { compact, formatRate, renderLine, sumUsage, type Usage } from "../extensions/format.ts";
import { createState, endParentResponse, noteChild, noteDelta, rates } from "../extensions/state.ts";

const zero: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

test("compact keeps the line short and stable", () => {
	assert.equal(compact(0), "0");
	assert.equal(compact(999), "999");
	assert.equal(compact(1_234), "1.2k");
	assert.equal(compact(12_000), "12k");
	assert.equal(compact(12_300_000), "12.3M");
});

test("renderLine is one line with every requested field", () => {
	const line = renderLine({
		totals: { input: 12_400, output: 3_100, cacheRead: 80_000, cacheWrite: 1_200 },
		subagents: 2,
		live: 42,
		average: 31.2,
	});
	assert.equal(line.includes("\n"), false);
	assert.match(line, /in 12\.4k/);
	assert.match(line, /out 3\.1k/);
	assert.match(line, /cacheR 80k/);
	assert.match(line, /cacheW 1\.2k/);
	assert.match(line, /42 tok\/s/);
	assert.match(line, /avg 31\.2/);
	assert.match(line, /\+2 sa/);
});

test("idle line uses a dash instead of a fake zero rate", () => {
	assert.equal(formatRate(undefined), "–");
	const line = renderLine({ totals: zero, subagents: 0 });
	assert.match(line, /– tok\/s · avg –/);
	assert.equal(line.includes("+"), false);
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

test("settled subagent tokens fold once into the session total", () => {
	const state = createState();
	const seen = new Set<string>();
	const event = {
		taskId: "task-1",
		responses: [{ tokens: { input: { state: "reported", value: 500 }, output: { state: "reported", value: 40 }, cacheRead: { state: "unavailable" }, cacheWrite: { state: "reported", value: 8 } } }],
	};
	assert.equal(noteChild(state, event, seen), true);
	assert.equal(noteChild(state, event, seen), false);
	assert.equal(noteChild(state, { taskId: "" }, seen), false);
	assert.deepEqual(sumUsage(state.parent, state.children), { input: 500, output: 40, cacheRead: 0, cacheWrite: 8 });
	assert.equal(state.subagents, 1);
});
