import assert from "node:assert/strict";
import test from "node:test";
import { translateTorogozUsage } from "../extensions/usage-source.ts";

const NOW = Date.parse("2026-10-27T12:00:00Z");
const DAY = 86_400_000;

const summary = (quotas: unknown[], plan: unknown = null) => ({
	object: "usage_summary",
	user: "root",
	window_days: 7,
	totals: { requests: 1204, prompt_tokens: 150_000_000, completion_tokens: 2_677_883, quota: 15_859_183 },
	plan,
	quotas,
});

test("unlimited payload shows totals on the plan line and no fake meters", () => {
	const usage = translateTorogozUsage(summary([
		{ model: "grok-4.7", allowance: "unlimited", limit_tokens: null, used_tokens: 145_508_102, remaining_tokens: null, period_end: "2026-11-20" },
	]), NOW);
	assert.ok(usage);
	assert.equal(usage.provider, "torogoz");
	assert.equal(usage.limits.length, 0);
	assert.match(usage.plan!, /root · 7d 152\.7M tok · 1\.2k req/);
});

test("limited quota rows become real metered windows with reset", () => {
	const usage = translateTorogozUsage(summary([
		{ model: "glm-5.3-flash", allowance: "limited", limit_tokens: 1_000_000, used_tokens: 250_000, limit_requests: 500, used_requests: 100, period_end: "2026-11-20" },
	]), NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 1);
	const limit = usage.limits[0];
	assert.equal(limit.name, "glm-5.3-flash");
	assert.equal(limit.windows.length, 2);
	assert.equal(limit.windows[0].label, "");
	assert.equal(limit.windows[0].usedPercent, 25);
	assert.equal(limit.windows[1].label, "req");
	assert.equal(limit.windows[1].usedPercent, 20);
	assert.equal(limit.windows[0].resetAt, Date.parse("2026-11-20T00:00:00Z"));
	assert.ok(Math.abs(limit.windows[0].windowSeconds - (limit.windows[0].resetAt! - NOW) / 1000) < 2);
});

test("unconfigured and malformed rows are skipped, plan name rides through", () => {
	const usage = translateTorogozUsage(summary([
		{ model: "qwen3.8-27b", allowance: "unconfigured", limit_tokens: null, used_tokens: 216, period_end: "2026-11-20" },
		{ model: "broken", allowance: "limited" },
		"not-an-object",
	], "basic"), NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 0);
	assert.match(usage.plan!, /^basic · /);
});

test("foreign or truncated payloads answer undefined, never throw", () => {
	assert.equal(translateTorogozUsage(null, NOW), undefined);
	assert.equal(translateTorogozUsage({}, NOW), undefined);
	assert.equal(translateTorogozUsage({ object: "other" }, NOW), undefined);
	assert.equal(translateTorogozUsage("junk", NOW), undefined);
});
