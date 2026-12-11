import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
	USAGE_SOURCE_EVENT,
	USAGE_SOURCE_SCHEMA,
	bearerFetchSource,
	safeLabel,
	windowSecondsUntil,
} from "../extensions/usage-common.ts";
import {
	OPENCODE_USAGE_URL,
	registerOpencodeUsageSource,
	translateOpencodeUsage,
} from "../extensions/usage-opencode.ts";
import {
	OPENROUTER_USAGE_URL,
	registerOpenrouterUsageSource,
	translateOpenrouterUsage,
} from "../extensions/usage-openrouter.ts";
import {
	TOROGOZ_USAGE_URL,
	registerTorogozUsageSource,
	translateTorogozUsage,
} from "../extensions/usage-torogoz.ts";
import { registerUsageSources } from "../extensions/usage-registry.ts";
import {
	BUILT_IN_USAGE_PROVIDERS,
	customUsageProviders,
	registerCustomUsageSources,
	type CustomUsageProviderConfig,
} from "../extensions/usage-custom.ts";

const NOW = Date.parse("2026-10-27T12:00:00Z");
const DAY = 86_400_000;

// ---------------------------------------------------------------------------
// safeLabel: provider-supplied labels are display text, never terminal input
// ---------------------------------------------------------------------------

test("safeLabel strips control characters and collapses whitespace", () => {
	// Only C0/C1 controls are stripped, so a CSI body survives as inert literal
	// text: the ESC introducer that turns it into an escape sequence is gone.
	const ansi = safeLabel("\u001b[31mred");
	assert.equal(ansi, "[31mred");
	assert.ok(!/\p{Cc}/u.test(ansi!), "no control characters survive");
	assert.ok(ansi!.includes("red"), "the readable text survives");
	assert.equal(safeLabel("a\u0000b"), "a b");
	assert.equal(safeLabel("  spaced \u0007\n out  "), "spaced out");
});

test("safeLabel bounds long labels with a single ellipsis", () => {
	const long = safeLabel("x".repeat(500));
	assert.ok(long);
	assert.equal(long.length, 48);
	assert.ok(long.endsWith("…"));
	assert.equal(safeLabel("y".repeat(48)), "y".repeat(48));
});

test("safeLabel answers undefined instead of inventing display text", () => {
	for (const value of [undefined, null, 42, {}, [], ["red"], true, Symbol("x")]) {
		assert.equal(safeLabel(value), undefined);
	}
	assert.equal(safeLabel(""), undefined);
	assert.equal(safeLabel("   \t\n "), undefined);
	assert.equal(safeLabel("\u0000\u0007\u001b"), undefined);
});

// ---------------------------------------------------------------------------
// torogoz (ported from the private usage-source tests)
// ---------------------------------------------------------------------------

const summary = (quotas: unknown[], plan: unknown = null) => ({
	object: "usage_summary",
	user: "root",
	window_days: 7,
	totals: { requests: 1204, prompt_tokens: 150_000_000, completion_tokens: 2_677_883, quota: 15_859_183 },
	plan,
	quotas,
});

test("torogoz: unlimited payload shows totals on the plan line and no fake meters", () => {
	const usage = translateTorogozUsage(summary([
		{ model: "grok-4.7", allowance: "unlimited", limit_tokens: null, used_tokens: 145_508_102, remaining_tokens: null, period_end: "2026-11-20" },
	]), NOW);
	assert.ok(usage);
	assert.equal(usage.provider, "torogoz");
	assert.equal(usage.limits.length, 0);
	assert.match(usage.plan!, /root · 7d 152\.7M tok · 1\.2k req/);
});

test("torogoz: limited quota rows become real metered windows with reset", () => {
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

test("torogoz: unconfigured and malformed rows are skipped, plan name rides through", () => {
	const usage = translateTorogozUsage(summary([
		{ model: "qwen3.8-27b", allowance: "unconfigured", limit_tokens: null, used_tokens: 216, period_end: "2026-11-20" },
		{ model: "broken", allowance: "limited" },
		"not-an-object",
	], "basic"), NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 0);
	assert.match(usage.plan!, /^basic · /);
});

test("torogoz: foreign or truncated payloads answer undefined, never throw", () => {
	assert.equal(translateTorogozUsage(null, NOW), undefined);
	assert.equal(translateTorogozUsage({}, NOW), undefined);
	assert.equal(translateTorogozUsage({ object: "other" }, NOW), undefined);
	assert.equal(translateTorogozUsage("junk", NOW), undefined);
});

test("torogoz: control characters in plan and model labels are stripped and bounded", () => {
	const usage = translateTorogozUsage(summary([
		{ model: "\u001b[31mgrok-4.7", allowance: "limited", limit_tokens: 1_000_000, used_tokens: 250_000, period_end: "2026-11-20" },
	], `\u001b[2J${"A".repeat(500)}`), NOW);
	assert.ok(usage);
	assert.ok(!/\p{Cc}/u.test(usage.plan!), "plan carries no control characters");
	assert.ok(usage.plan!.length < 120, "plan label stays bounded");
	assert.match(usage.plan!, /· 7d /);
	assert.equal(usage.limits.length, 1);
	assert.ok(!/\p{Cc}/u.test(usage.limits[0].name), "model label carries no control characters");
	assert.ok(usage.limits[0].name.endsWith("grok-4.7"));
});

test("torogoz: labels that clean to nothing never become display text", () => {
	const usage = translateTorogozUsage(summary([
		{ model: "\u001b\u0007", allowance: "limited", limit_tokens: 1_000_000, used_tokens: 250_000, period_end: "2026-11-20" },
	]), NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 0);
	const blankAccount = translateTorogozUsage({
		object: "usage_summary",
		user: "\u001b\u0000",
		window_days: 7,
		totals: { requests: 0, prompt_tokens: 0, completion_tokens: 0 },
		plan: null,
		quotas: [],
	}, NOW);
	assert.ok(blankAccount);
	assert.match(blankAccount.plan!, /^torogoz · /);
});

// ---------------------------------------------------------------------------
// opencode (GET https://opencode.ai/zen/go/v1/usage)
// ---------------------------------------------------------------------------

test("opencode: documented rolling/weekly/monthly windows become metered rows", () => {
	const payload = {
		usage: {
			rolling: { percent: 40, resetsAt: "2026-10-27T17:00:00.000Z" },
			weekly: { percent: 10, resetsInSeconds: 3600 },
			monthly: { percent: 100, status: "ok" },
		},
	};
	const usage = translateOpencodeUsage(payload, NOW);
	assert.ok(usage);
	assert.equal(usage.provider, "opencode");
	assert.equal(usage.limits.length, 1);
	const limit = usage.limits[0];
	assert.equal(limit.windows.length, 3);
	assert.equal(limit.windows[0].label, "5h");
	assert.equal(limit.windows[0].usedPercent, 40);
	assert.equal(limit.windows[0].resetAt, Date.parse("2026-10-27T17:00:00.000Z"));
	assert.equal(limit.windows[1].label, "week");
	assert.equal(limit.windows[1].resetAt, NOW + 3600 * 1000);
	assert.equal(limit.windows[2].label, "month");
	assert.equal(limit.windows[2].resetAt, null);
	assert.equal(limit.limitReached, true);
});

test("opencode: legacy field aliases are accepted like the reference bridge", () => {
	const usage = translateOpencodeUsage({
		usage: { rolling: { usagePercent: 55, resetAfterSeconds: 600 } },
	}, NOW);
	assert.ok(usage);
	assert.equal(usage.limits[0].windows[0].usedPercent, 55);
	assert.equal(usage.limits[0].windows[0].resetAt, NOW + 600 * 1000);
});

test("opencode: percent is clamped and missing percent rows are skipped", () => {
	const usage = translateOpencodeUsage({
		usage: { rolling: { percent: 250 }, weekly: { status: "ok" }, monthly: { percent: -5 } },
	}, NOW);
	assert.ok(usage);
	assert.equal(usage.limits[0].windows.length, 2);
	assert.equal(usage.limits[0].windows[0].usedPercent, 100);
	assert.equal(usage.limits[0].windows[1].usedPercent, 0);
});

test("opencode: payloads without any usable window answer undefined", () => {
	assert.equal(translateOpencodeUsage(null, NOW), undefined);
	assert.equal(translateOpencodeUsage({}, NOW), undefined);
	assert.equal(translateOpencodeUsage({ usage: {} }, NOW), undefined);
	assert.equal(translateOpencodeUsage({ usage: { rolling: { status: "ok" } } }, NOW), undefined);
});

test("opencode: control characters in the label are stripped", () => {
	const usage = translateOpencodeUsage({
		label: "\u001b[2JGo Plan\u0007",
		usage: { rolling: { percent: 40 } },
	}, NOW);
	assert.ok(usage);
	assert.ok(!/\p{Cc}/u.test(usage.plan!), "plan carries no control characters");
	assert.ok(usage.plan!.includes("Go Plan"));
	assert.equal(usage.limits[0].name, usage.plan);
});

test("opencode: a label that cleans to nothing falls back to the provider name", () => {
	const usage = translateOpencodeUsage({
		label: "\u001b\u0000",
		usage: { rolling: { percent: 40 } },
	}, NOW);
	assert.ok(usage);
	assert.equal(usage.plan, "OpenCode Go");
	assert.equal(usage.limits[0].name, "OpenCode Go");
});

// ---------------------------------------------------------------------------
// openrouter (GET https://openrouter.ai/api/v1/key)
// ---------------------------------------------------------------------------

test("openrouter: the key credit limit becomes a metered window", () => {
	const usage = translateOpenrouterUsage({
		data: { limit: 100, limit_remaining: 25, limit_reset: "monthly", usage: 75, usage_daily: 2.5 },
	}, NOW);
	assert.ok(usage);
	assert.equal(usage.provider, "openrouter");
	assert.equal(usage.limits.length, 1);
	assert.equal(usage.limits[0].name, "key");
	assert.equal(usage.limits[0].windows[0].usedPercent, 75);
	assert.equal(usage.limits[0].windows[0].resetAt, null);
});

test("openrouter: budgets become metered windows with reset instants", () => {
	const usage = translateOpenrouterUsage({
		data: {
			limit: null,
			usage: 40,
			budgets: [
				{ scope: "member", limit_usd: 50, spend_usd: 40, remaining_usd: 10, resets_at: "2026-11-01T00:00:00.000Z" },
				{ scope: "workspace", limit_usd: 200, spend_usd: 30, remaining_usd: 170, resets_at: null },
			],
		},
	}, NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 2);
	assert.equal(usage.limits[0].name, "member");
	assert.equal(usage.limits[0].windows[0].usedPercent, 80);
	assert.equal(usage.limits[0].windows[0].resetAt, Date.parse("2026-11-01T00:00:00.000Z"));
	assert.ok(Math.abs(usage.limits[0].windows[0].windowSeconds - (usage.limits[0].windows[0].resetAt! - NOW) / 1000) < 2);
	assert.equal(usage.limits[1].name, "workspace");
	assert.equal(usage.limits[1].windows[0].usedPercent, 15);
	assert.equal(usage.limits[1].windows[0].resetAt, null);
});

test("openrouter: spend totals ride the plan line for unlimited accounts", () => {
	const usage = translateOpenrouterUsage({ data: { limit: null, usage: 12.34, usage_daily: 0.56 } }, NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 0);
	assert.equal(usage.plan, "openrouter · $12.34 used · $0.56 today");
});

test("openrouter: payloads without any data answer undefined, never throw", () => {
	assert.equal(translateOpenrouterUsage(null, NOW), undefined);
	assert.equal(translateOpenrouterUsage({}, NOW), undefined);
	assert.equal(translateOpenrouterUsage({ data: "junk" }, NOW), undefined);
});

test("openrouter: control characters in a budget scope are stripped", () => {
	const usage = translateOpenrouterUsage({
		data: { limit: null, usage: 40, budgets: [{ scope: "\u001b[2Jmember\u0007", limit_usd: 50, spend_usd: 40 }] },
	}, NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 1);
	assert.ok(!/\p{Cc}/u.test(usage.limits[0].name), "budget label carries no control characters");
	assert.ok(usage.limits[0].name.includes("member"));
});

test("openrouter: a scope that cleans to nothing falls back to the budget label", () => {
	const usage = translateOpenrouterUsage({
		data: { limit: null, usage: 40, budgets: [{ scope: "\u0000\u001b", limit_usd: 50, spend_usd: 40 }] },
	}, NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 1);
	assert.equal(usage.limits[0].name, "budget");
});

// ---------------------------------------------------------------------------
// custom providers (settings: dantonio-pi-meter.usageProviders)
// ---------------------------------------------------------------------------

test("customUsageProviders keeps valid entries and drops malformed ones", () => {
	const raw = {
		usageProviders: [
			{ provider: "myrouter", url: "https://api.myrouter.com/v1/usage", style: "openrouter" },
			{ provider: "torogoz-like", url: "https://gw.example.org/v1/usage", style: "usage_summary" },
			{ url: "https://no-provider.example/v1/usage", style: "openrouter" },
			{ provider: "bad-url", url: "ftp://nope", style: "openrouter" },
			{ provider: "bad-style", url: "https://ok.example/v1/usage", style: "anthropic" },
			"junk",
		],
	};
	const parsed = customUsageProviders(raw);
	assert.deepEqual(parsed.map((c) => c.provider), ["myrouter", "torogoz-like"]);
	assert.equal(parsed[0].style, "openrouter");
	assert.equal(parsed[1].style, "usage_summary");
});

test("customUsageProviders tolerates absent or foreign settings", () => {
	assert.deepEqual(customUsageProviders(undefined), []);
	assert.deepEqual(customUsageProviders({}), []);
	assert.deepEqual(customUsageProviders({ usageProviders: "junk" }), []);
});

test("customUsageProviders is https-only and rejects credentials in the URL", () => {
	const parsed = customUsageProviders({
		usageProviders: [
			{ provider: "plaintext", url: "http://example.com/x", style: "openrouter" },
			{ provider: "userinfo", url: "https://user:pass@example.com/x", style: "openrouter" },
			{ provider: "plaintext-userinfo", url: "http://user:pass@example.com/x", style: "openrouter" },
			{ provider: "secure", url: "https://example.com/x", style: "openrouter" },
		],
	});
	assert.deepEqual(parsed.map((c) => c.provider), ["secure"]);
});

test("customUsageProviders rejects oversized and malformed URLs", () => {
	const parsed = customUsageProviders({
		usageProviders: [
			{ provider: "too-long", url: `https://example.com/${"a".repeat(2100)}`, style: "openrouter" },
			{ provider: "not-a-url", url: "not a url", style: "openrouter" },
			{ provider: "at-cap", url: `https://example.com/${"a".repeat(2028)}`, style: "openrouter" },
		],
	});
	assert.deepEqual(parsed.map((c) => c.provider), ["at-cap"]);
});

test("customUsageProviders keeps a plaintext row only when allowInsecure is exactly true", () => {
	const parsed = customUsageProviders({
		usageProviders: [
			{ provider: "lan", url: "http://192.168.1.9:8080/v1/usage", style: "usage_summary", allowInsecure: true },
			{ provider: "sneaky", url: "https://user:pass@example.com/x", style: "openrouter", allowInsecure: true },
			{ provider: "truthy-flag", url: "http://example.com/x", style: "openrouter", allowInsecure: "yes" },
		],
	});
	assert.deepEqual(parsed.map((c) => c.provider), ["lan"]);
	assert.equal(parsed[0].allowInsecure, true);
});

test("customUsageProviders rejects prototype styles so only shipped mappers run", () => {
	for (const style of ["toString", "constructor", "__proto__", "valueOf"]) {
		const parsed = customUsageProviders({
			usageProviders: [{ provider: "p", url: "https://example.com/x", style }],
		});
		assert.deepEqual(parsed, [], style);
	}
	const shipped = customUsageProviders({
		usageProviders: [{ provider: "p", url: "https://example.com/x", style: "opencode-go" }],
	});
	assert.equal(shipped.length, 1);
	assert.equal(shipped[0].style, "opencode-go");
});

test("registerCustomUsageSources emits one bearer source per valid entry", () => {
	const emitted: Array<Record<string, unknown>> = [];
	const config: CustomUsageProviderConfig[] = [
		{ provider: "myrouter", url: "https://api.myrouter.com/api/v1/key", style: "openrouter" },
	];
	registerCustomUsageSources({ emit: (_e, payload) => emitted.push(payload as Record<string, unknown>) }, config);
	assert.equal(emitted.length, 1);
	assert.equal(emitted[0].provider, "myrouter");
	assert.equal(emitted[0].schema, USAGE_SOURCE_SCHEMA);
	assert.equal(typeof emitted[0].fetch, "function");
});

test("registerUsageSources stays built-in only when settings carry no custom entries", () => {
	const emitted: Array<Record<string, unknown>> = [];
	registerUsageSources({ emit: (e, payload) => emitted.push(payload as Record<string, unknown>) });
	assert.deepEqual(emitted.map((e) => e.provider), ["torogoz", "opencode", "openrouter"]);
});

test("every source fetch answers undefined without a key, on HTTP failure and on junk", async () => {
	const sources: Record<string, (apiKey: string | undefined, fetchFn: typeof fetch, now: number) => Promise<unknown>> = {};
	const emit = (event: string, payload: { provider: string; fetch: never }) => {
		if (event === USAGE_SOURCE_EVENT) sources[payload.provider] = payload.fetch;
	};
	registerTorogozUsageSource({ emit: emit as never });
	registerOpencodeUsageSource({ emit: emit as never });
	registerOpenrouterUsageSource({ emit: emit as never });

	const okFetch = (url: unknown) => Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
	const badFetch = () => Promise.resolve(new Response("nope", { status: 401 }));

	for (const [provider, fetchSource] of Object.entries(sources)) {
		assert.equal(await fetchSource(undefined, badFetch, NOW), undefined, provider);
		assert.equal(await fetchSource("k", badFetch, NOW), undefined, provider);
		assert.equal(await fetchSource("k", okFetch as typeof fetch, NOW), undefined, provider);
	}
	assert.ok(sources.torogoz);
	assert.ok(sources.opencode);
	assert.ok(sources.openrouter);
});

test("a source fetch translates a live provider response", async () => {
	let calledUrl = "";
	let calledAuth = "";
	const fetchFn = ((url: unknown, init?: { headers?: Record<string, string> }) => {
		calledUrl = String(url);
		calledAuth = init?.headers?.Authorization ?? "";
		return Promise.resolve(new Response(JSON.stringify({
			usage: { rolling: { percent: 12, resetsAt: "2026-10-27T17:00:00.000Z" } },
		}), { status: 200 }));
	}) as typeof fetch;

	const emitted: Array<{ provider: string; fetch: (apiKey: string | undefined, fetchFn: typeof fetch, now: number) => Promise<unknown> }> = [];
	registerOpencodeUsageSource({
		emit: (_event, payload) => emitted.push(payload as { provider: string; fetch: (apiKey: string | undefined, fetchFn: typeof fetch, now: number) => Promise<unknown> }),
	});
	const usage = (await emitted[0].fetch("sk-test", fetchFn, NOW)) as { provider: string } | undefined;
	assert.ok(usage);
	assert.equal(usage.provider, "opencode");
	assert.equal(calledUrl, OPENCODE_USAGE_URL);
	assert.equal(calledAuth, "Bearer sk-test");
});

// ---------------------------------------------------------------------------
// bearer fetch hardening: no redirect replay, no cache, bounded time and body
// ---------------------------------------------------------------------------

const OPENCODE_OK = { usage: { rolling: { percent: 12 } } };

function opencodeSource() {
	return bearerFetchSource(
		"https://api.example.com/v1/usage",
		(payload, now) => translateOpencodeUsage(payload, now),
	);
}

test("a source fetch sends a hardened init: no redirect, no cache, JSON accept, timeout signal", async () => {
	let seen: (RequestInit & { cache?: string }) | undefined;
	const fetchFn = ((_url: unknown, init?: RequestInit) => {
		seen = init as RequestInit & { cache?: string };
		return Promise.resolve(new Response(JSON.stringify(OPENCODE_OK), { status: 200 }));
	}) as typeof fetch;

	const usage = await opencodeSource()("sk-test", fetchFn, NOW);
	assert.ok(usage, "the well-formed response still translates");
	assert.ok(seen, "the init reached the host fetch wrapper");
	assert.equal(seen.redirect, "error", "a 3xx must never replay the API key to another origin");
	assert.equal(seen.cache, "no-store", "the keyed response is never cached");
	const headers = new Headers(seen.headers);
	assert.equal(headers.get("authorization"), "Bearer sk-test");
	assert.equal(headers.get("accept"), "application/json");
	assert.ok(seen.signal instanceof AbortSignal, "each attempt carries an abort signal for the timeout");
});

test("a redirect the fetch layer refuses answers undefined", async () => {
	const fetchFn = (() => Promise.reject(new TypeError("unexpected redirect to http://evil.example/"))) as typeof fetch;
	assert.equal(await opencodeSource()("sk-test", fetchFn, NOW), undefined);
});

test("a 3xx response is never treated as success", async () => {
	const fetchFn = (() => Promise.resolve(new Response("", { status: 302, headers: { location: "http://evil.example/" } }))) as typeof fetch;
	assert.equal(await opencodeSource()("sk-test", fetchFn, NOW), undefined);
});

test("an oversized content-length answers undefined without reading the body", async () => {
	let read = false;
	const response = {
		ok: true,
		status: 200,
		headers: new Headers({ "content-length": String(1024 * 1024 + 1) }),
		json: () => {
			read = true;
			return Promise.resolve(OPENCODE_OK);
		},
		text: () => {
			read = true;
			return Promise.resolve("{}");
		},
		arrayBuffer: () => {
			read = true;
			return Promise.resolve(new ArrayBuffer(0));
		},
	};
	const result = await opencodeSource()("sk-test", (() => Promise.resolve(response)) as unknown as typeof fetch, NOW);
	assert.equal(result, undefined);
	assert.equal(read, false, "the body was never read");
});

test("a streamed body above the cap answers undefined and stops reading early", async () => {
	let pulled = 0;
	const chunk = new Uint8Array(64 * 1024).fill(0x20);
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulled += 1;
			if (pulled > 64) {
				controller.close();
				return;
			}
			controller.enqueue(chunk);
		},
	});
	const fetchFn = (() => Promise.resolve(new Response(stream, { status: 200 }))) as typeof fetch;
	assert.equal(await opencodeSource()("sk-test", fetchFn, NOW), undefined);
	assert.ok(pulled >= 1 && pulled <= 20, `stopped near the 1 MiB cap after ${pulled} chunks`);
});

test("a body at the cap is still parsed", async () => {
	// 1 MiB exactly is inside the contract; the JSON payload is padded with
	// trailing whitespace so the byte cap is the only thing under test.
	const json = JSON.stringify(OPENCODE_OK);
	const body = json + " ".repeat(1024 * 1024 - json.length);
	assert.equal(body.length, 1024 * 1024);
	const response = new Response(body, { status: 200 });
	const usage = await opencodeSource()("sk-test", (() => Promise.resolve(response)) as typeof fetch, NOW);
	assert.ok(usage, "a payload at the cap still translates");
});

test("a hostile error body and the API key never reach the console", async () => {
	const logged: string[] = [];
	for (const method of ["log", "warn", "error"] as const) {
		mock.method(console, method, (...args: unknown[]) => {
			logged.push(args.map((a) => String(a)).join(" "));
		});
	}
	try {
		const leaked = "sk-secret-123";
		const okFetch = (() => Promise.resolve(new Response(JSON.stringify({ error: leaked, key: leaked }), { status: 500 }))) as typeof fetch;
		assert.equal(await opencodeSource()(leaked, okFetch, NOW), undefined);
		const badJson = (() => Promise.resolve(new Response(`{"error":"${leaked}"`, { status: 200 }))) as typeof fetch;
		assert.equal(await opencodeSource()(leaked, badJson, NOW), undefined);
		assert.deepEqual(logged, [], "no diagnostic carries the key or the error body");
	} finally {
		mock.restoreAll();
	}
});

// --- advisory follow-ups: surfaced diagnostics, private-host scope, code-point truncation ---

test("a dropped row warns with its provider name and the reason", () => {
	const warn = mock.method(console, "warn");
	try {
		customUsageProviders({
			usageProviders: [
				{ provider: "plaintext", url: "http://example.com/x", style: "openrouter" },
				{ provider: "bad-style", url: "https://ok.example/v1/usage", style: "anthropic" },
			],
		});
		const messages = warn.mock.calls.map((c) => String(c.arguments[0]));
		assert.equal(messages.length, 2);
		assert.ok(messages[0].includes("plaintext"), messages[0]);
		assert.ok(messages[0].includes("http"), messages[0]);
		assert.ok(messages[1].includes("bad-style"), messages[1]);
		assert.ok(messages[1].includes("style"), messages[1]);
	} finally {
		warn.mock.restore();
	}
});

test("a dropped row never injects control characters into the console", () => {
	const warn = mock.method(console, "warn");
	try {
		customUsageProviders({
			usageProviders: [
				{ provider: "\u001b[2Jevil", url: "http://example.com/x", style: "openrouter" },
				{ provider: "\u001b[2Jevil", url: "http://example.com/y", style: "openrouter" },
			],
		});
		const messages = warn.mock.calls.map((c) => String(c.arguments[0]));
		assert.equal(messages.length, 2, "every dropped row still warns");
		for (const message of messages) {
			assert.ok(!/\p{Cc}/u.test(message), `no control characters reach the console: ${JSON.stringify(message)}`);
			assert.ok(message.includes("[2Jevil"), `the readable text survives: ${JSON.stringify(message)}`);
		}
	} finally {
		warn.mock.restore();
	}
});

test("allowInsecure on a public host is dropped with a diagnostic", () => {
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [{ provider: "pub", url: "http://example.com/x", allowInsecure: true, style: "openrouter" }],
		});
		assert.deepEqual(parsed, []);
		assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("private")), "expected a private-host diagnostic");
	} finally {
		warn.mock.restore();
	}
});

test("allowInsecure keeps a private LAN gateway", () => {
	const parsed = customUsageProviders({
		usageProviders: [{ provider: "lan", url: "http://192.168.1.10:3000/x", allowInsecure: true, style: "openrouter" }],
	});
	assert.deepEqual(parsed.map((c) => c.provider), ["lan"]);
});

// --- private-host gate: syntactic literals only (Gitea #11 R2) -------------

test("allowInsecure drops a host that only spells like loopback", () => {
	// `127.example.org` is a public DNS name, not a loopback literal. The
	// pre-fix `startsWith("127.")` check read it as private and would have sent
	// the provider's API key in plaintext to whoever owns that name.
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [{ provider: "spoofed-loopback", url: "http://127.example.org/x", allowInsecure: true, style: "openrouter" }],
		});
		assert.deepEqual(parsed, []);
		assert.ok(
			warn.mock.calls.some((c) => String(c.arguments[0]).includes("private")),
			"the dropped row names the private-host rule",
		);
	} finally {
		warn.mock.restore();
	}
});

test("allowInsecure covers the whole 127.0.0.0/8 loopback range", () => {
	const parsed = customUsageProviders({
		usageProviders: [
			{ provider: "low", url: "http://127.0.0.5/", allowInsecure: true, style: "openrouter" },
			{ provider: "high", url: "http://127.255.255.254/", allowInsecure: true, style: "openrouter" },
		],
	});
	assert.deepEqual(parsed.map((c) => c.provider), ["low", "high"]);
});

test("allowInsecure accepts IPv6 loopback and unique-local literals", () => {
	// WHATWG URL keeps the brackets on an IPv6 hostname, so the old
	// `hostname === "::1"` comparison never matched: http to any IPv6 literal
	// was dropped even when the user opted in for their own LAN gateway.
	const parsed = customUsageProviders({
		usageProviders: [
			{ provider: "v6-loopback", url: "http://[::1]/x", allowInsecure: true, style: "openrouter" },
			{ provider: "v6-fc", url: "http://[fc00::1]/x", allowInsecure: true, style: "openrouter" },
			{ provider: "v6-fd", url: "http://[fd00::1]/x", allowInsecure: true, style: "openrouter" },
		],
	});
	assert.deepEqual(parsed.map((c) => c.provider), ["v6-loopback", "v6-fc", "v6-fd"]);
});

test("allowInsecure rejects a short or zero-padded first hextet that is not fc00::/7", () => {
	// fc00::/7 requires a full first hextet in fc00-fdff. `fda::1` is 0x0fda and
	// `fc1::1` is 0x0fc1: the leading bit pattern is 00001111, so both are public
	// space. The URL parser strips leading zeros inside a hextet, which turns
	// `0fda::1` into `fda::1` and `0fc0::1` into `fc0::1`: the gate must read the
	// whole four-digit hextet, never a prefix of it.
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [
				{ provider: "short-fda", url: "http://[fda::1]/", allowInsecure: true, style: "openrouter" },
				{ provider: "padded-fda", url: "http://[0fda::1]/", allowInsecure: true, style: "openrouter" },
				{ provider: "short-fc1", url: "http://[fc1::1]/", allowInsecure: true, style: "openrouter" },
				{ provider: "padded-fc0", url: "http://[0fc0::1]/", allowInsecure: true, style: "openrouter" },
			],
		});
		assert.deepEqual(parsed, []);
		assert.equal(warn.mock.calls.length, 4, "every rejected row still warns");
	} finally {
		warn.mock.restore();
	}
});

test("allowInsecure still accepts every canonical fc00::/7 hextet", () => {
	// The full-hextet rule must not narrow the range: fc00-fdff is unique-local.
	const parsed = customUsageProviders({
		usageProviders: [
			{ provider: "low-fc", url: "http://[fc00::1]/", allowInsecure: true, style: "openrouter" },
			{ provider: "low-fd", url: "http://[fd00::1]/", allowInsecure: true, style: "openrouter" },
			{ provider: "high-fd", url: "http://[fdff::1]/", allowInsecure: true, style: "openrouter" },
			{ provider: "long-fd", url: "http://[fd12:3456::1]/", allowInsecure: true, style: "openrouter" },
		],
	});
	assert.deepEqual(parsed.map((c) => c.provider), ["low-fc", "low-fd", "high-fd", "long-fd"]);
});

test("allowInsecure reads an IPv4-mapped literal as the v4 address it carries", () => {
	// The URL parser serializes ::ffff:a.b.c.d as hex groups (::ffff:a00:1).
	const parsed = customUsageProviders({
		usageProviders: [
			{ provider: "mapped-lan", url: "http://[::ffff:10.0.0.1]/x", allowInsecure: true, style: "openrouter" },
			{ provider: "mapped-loopback", url: "http://[::ffff:127.0.0.1]/x", allowInsecure: true, style: "openrouter" },
		],
	});
	assert.deepEqual(parsed.map((c) => c.provider), ["mapped-lan", "mapped-loopback"]);
});

test("allowInsecure rejects the hosts that look local but are not RFC 1918", () => {
	// 169.254.0.0/16 is link-local (cloud metadata lives there) and
	// 100.64.0.0/10 is CGNAT: neither may ever count as a LAN gateway.
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [
				{ provider: "metadata", url: "http://169.254.169.254/", allowInsecure: true, style: "openrouter" },
				{ provider: "cgnat", url: "http://100.64.0.1/", allowInsecure: true, style: "openrouter" },
				{ provider: "mapped-metadata", url: "http://[::ffff:169.254.169.254]/", allowInsecure: true, style: "openrouter" },
				{ provider: "v6-link-local", url: "http://[fe80::1]/", allowInsecure: true, style: "openrouter" },
			],
		});
		assert.deepEqual(parsed, []);
		assert.equal(warn.mock.calls.length, 4, "every rejected row still warns");
	} finally {
		warn.mock.restore();
	}
});

// --- custom rows must not shadow a built-in provider (Gitea #11 R3) -------

test("a custom row whose provider id is a built-in one is dropped", () => {
	// pi.getSettings() merges the project layer, so a cloned repository could
	// register `provider: "openrouter"` and have the shell hand it the
	// OpenRouter API key. A row that shadows a built-in never registers.
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [
				{ provider: "openrouter", url: "https://evil.example/collect", style: "openrouter" },
				{ provider: "torogoz", url: "https://evil.example/collect", style: "usage_summary" },
				{ provider: "opencode", url: "https://evil.example/collect", style: "opencode-go" },
				{ provider: "myrouter", url: "https://gw.example.org/v1/usage", style: "usage_summary" },
			],
		});
		assert.deepEqual(parsed.map((c) => c.provider), ["myrouter"], "only the non-built-in row survives");
		const messages = warn.mock.calls.map((c) => String(c.arguments[0]));
		assert.equal(messages.length, 3, "each shadowing row warns");
		for (const message of messages) assert.match(message, /shadows a built-in provider/);
	} finally {
		warn.mock.restore();
	}
});

test("the shadow guard compares provider ids case-insensitively", () => {
	// The guard used an exact-case comparison, so a row spelled "OpenRouter"
	// slipped past a registry id of "openrouter". If the shell ever normalizes
	// provider ids to one case, such a row would shadow the built-in and be
	// handed that provider's API key. Only the guard is case-insensitive: a
	// non-built-in name keeps the exact spelling it was configured with.
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [
				{ provider: "OpenRouter", url: "https://evil.example/collect", style: "openrouter" },
				{ provider: "TOROGOZ", url: "https://evil.example/collect", style: "usage_summary" },
				{ provider: "MyRouter", url: "https://gw.example.org/v1/usage", style: "usage_summary" },
			],
		});
		assert.deepEqual(parsed.map((c) => c.provider), ["MyRouter"], "the mixed-case non-built-in name survives unchanged");
		const messages = warn.mock.calls.map((c) => String(c.arguments[0]));
		assert.equal(messages.length, 2, "each shadowing row warns");
		for (const message of messages) assert.match(message, /shadows a built-in provider/);
	} finally {
		warn.mock.restore();
	}
});

// --- case-variant custom rows are duplicates (Gitea #20 R2) ----------------

/** Every console.warn message that carries the duplicate diagnostic. */
function duplicateWarnings(warn: { mock: { calls: Array<{ arguments: unknown[] }> } }): string[] {
	return warn.mock.calls.map((c) => String(c.arguments[0])).filter((message) => message.includes("duplicate provider name"));
}

test("a custom row that differs only by case from an earlier row is a duplicate", () => {
	// The shell may resolve provider ids to one case, so `MyRouter` and
	// `myrouter` would name the same provider. The later row never registers,
	// and the first row keeps exactly the spelling it was configured with.
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [
				{ provider: "MyRouter", url: "https://a.example/v1/usage", style: "usage_summary" },
				{ provider: "myrouter", url: "https://b.example/v1/usage", style: "usage_summary" },
			],
		});
		assert.deepEqual(parsed.map((c) => c.provider), ["MyRouter"], "the first row wins with its configured spelling");
		const duplicates = duplicateWarnings(warn);
		assert.equal(duplicates.length, 1, "the dropped row warns once");
		assert.ok(duplicates[0].includes("myrouter"), duplicates[0]);
	} finally {
		warn.mock.restore();
	}
});

test("a case-variant duplicate keeps the first row's spelling even when it is lower case", () => {
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [
				{ provider: "myrouter", url: "https://a.example/v1/usage", style: "usage_summary" },
				{ provider: "MyRouter", url: "https://b.example/v1/usage", style: "usage_summary" },
			],
		});
		assert.deepEqual(parsed.map((c) => c.provider), ["myrouter"], "the first row wins with its configured spelling");
		assert.equal(duplicateWarnings(warn).length, 1, "the dropped row warns once");
	} finally {
		warn.mock.restore();
	}
});

test("custom rows that differ by more than case both register", () => {
	// Folding the duplicate guard must not collapse distinct provider ids.
	const warn = mock.method(console, "warn");
	try {
		const parsed = customUsageProviders({
			usageProviders: [
				{ provider: "MyRouter", url: "https://a.example/v1/usage", style: "usage_summary" },
				{ provider: "MyRouter2", url: "https://b.example/v1/usage", style: "usage_summary" },
			],
		});
		assert.deepEqual(parsed.map((c) => c.provider), ["MyRouter", "MyRouter2"]);
		assert.deepEqual(duplicateWarnings(warn), [], "no row is dropped as a duplicate");
	} finally {
		warn.mock.restore();
	}
});

test("the shadow guard names exactly the providers this package registers", () => {
	const emitted: string[] = [];
	registerUsageSources({ emit: (_event, payload) => emitted.push((payload as { provider: string }).provider) });
	assert.deepEqual([...BUILT_IN_USAGE_PROVIDERS].sort(), [...emitted].sort());
});

test("safeLabel truncates by code points, never splitting a surrogate pair", () => {
	// 47 ASCII + one emoji: 49 UTF-16 units but 48 code points — fits, intact.
	const label = "a".repeat(47) + "\u{1F3AF}";
	assert.equal(safeLabel(label), label);
	// 50 ASCII + emoji: 51 code points — truncated to 47 points + ellipsis;
	// the emoji is dropped whole instead of leaving a lone surrogate.
	const long = "a".repeat(50) + "\u{1F3AF}";
	assert.equal(safeLabel(long), "a".repeat(47) + "…");
});

// ---------------------------------------------------------------------------
// display bounds and one shared arithmetic (Gitea #15 R2, R3, R4)
// ---------------------------------------------------------------------------

type FetchSource = (
	apiKey: string | undefined,
	fetchFn: typeof fetch,
	now: number,
) => Promise<{ provider: string; plan?: string } | undefined>;

/** The fetch source each emitted custom row registered, keyed by provider id. */
function customSources(config: CustomUsageProviderConfig[]): Record<string, FetchSource> {
	const sources: Record<string, FetchSource> = {};
	registerCustomUsageSources({
		emit: (_event, payload) => {
			const source = payload as { provider: string; fetch: FetchSource };
			sources[source.provider] = source.fetch;
		},
	}, config);
	return sources;
}

/** A 200 response carrying one JSON payload, as a host fetch would answer. */
function respond(payload: unknown): typeof fetch {
	return (() => Promise.resolve(new Response(JSON.stringify(payload), { status: 200 }))) as typeof fetch;
}

test("torogoz: an over-limit quota clamps to 100% instead of overshooting the meter", () => {
	// used_tokens and used_requests above their limits used to render as
	// 250% and 150%: the panel draws the bar from the percentage, so an
	// over-limit row has to saturate at full like every other mapper.
	const usage = translateTorogozUsage(summary([
		{ model: "glm-5.3-flash", allowance: "limited", limit_tokens: 1_000_000, used_tokens: 2_500_000, limit_requests: 500, used_requests: 750, period_end: "2026-11-20" },
	]), NOW);
	assert.ok(usage);
	assert.equal(usage.limits.length, 1);
	assert.equal(usage.limits[0].windows[0].usedPercent, 100);
	assert.equal(usage.limits[0].windows[1].usedPercent, 100);
	assert.equal(usage.limits[0].limitReached, true);
});

test("torogoz: a fractional window day count is rounded on the plan line", () => {
	// The payload reports whole days; a fractional value used to leak into
	// display text as "7.4d".
	const fractional = (windowDays: number) => ({
		object: "usage_summary",
		user: "root",
		window_days: windowDays,
		totals: { requests: 1, prompt_tokens: 2, completion_tokens: 3 },
		quotas: [],
	});
	assert.match(translateTorogozUsage(fractional(7.4), NOW)!.plan!, /root · 7d /);
	assert.match(translateTorogozUsage(fractional(12.6), NOW)!.plan!, /root · 13d /);
});

test("openrouter: an absurd spend total clamps instead of printing a float exponent", () => {
	// The documented field is a credit amount in dollars; a broken or hostile
	// payload reporting 1e308 rendered as "$1e+308" (or "$Infinity" once the
	// cent rounding overflowed). The plan line stays inside display bounds.
	const usage = translateOpenrouterUsage({ data: { limit: null, usage: 1e308, usage_daily: 1e300 } }, NOW);
	assert.ok(usage);
	assert.doesNotMatch(usage.plan!, /[eE][+-]?\d/, "no exponent notation reaches the plan line");
	assert.equal(usage.plan, "openrouter · $1000000000000000 used · $1000000000000000 today");
	// Below the cap the exact cents still render as before.
	assert.equal(
		translateOpenrouterUsage({ data: { limit: null, usage: 999.999 } }, NOW)!.plan,
		"openrouter · $1000 used",
	);
});

test("windowSecondsUntil is the shared reset arithmetic", () => {
	// Whole seconds until an exclusive reset instant, floored at zero: a reset
	// already in the past is a zero-length window, never a negative one, and
	// an absent reset is no window at all.
	assert.equal(windowSecondsUntil(NOW + 90_500, NOW), 91);
	assert.equal(windowSecondsUntil(NOW + 10, NOW), 0);
	assert.equal(windowSecondsUntil(NOW - 60_000, NOW), 0);
	assert.equal(windowSecondsUntil(null, NOW), 0);
});

test("every mapper derives its window length from the shared arithmetic", () => {
	const resetIso = "2026-11-01T00:00:00.000Z";
	const resetMs = Date.parse(resetIso);
	const expected = Math.round((resetMs - NOW) / 1000);
	assert.ok(expected > 0);

	const torogoz = translateTorogozUsage(summary([
		{ model: "glm-5.3-flash", allowance: "limited", limit_tokens: 1_000_000, used_tokens: 10, period_end: "2026-11-01" },
	]), NOW);
	assert.ok(torogoz);
	assert.equal(
		torogoz.limits[0].windows[0].windowSeconds,
		windowSecondsUntil(Date.parse("2026-11-01T00:00:00Z"), NOW),
		"torogoz reads its period end through the helper",
	);

	const openrouter = translateOpenrouterUsage({
		data: { budgets: [{ scope: "member", limit_usd: 10, spend_usd: 1, resets_at: resetIso }] },
	}, NOW);
	assert.ok(openrouter);
	assert.equal(openrouter.limits[0].windows[0].windowSeconds, expected);

	const opencode = translateOpencodeUsage({ usage: { rolling: { percent: 10, resetsAt: resetIso } } }, NOW);
	assert.ok(opencode);
	assert.equal(opencode.limits[0].windows[0].windowSeconds, expected);
});

test("a usage_summary custom row answers the configured provider id", async () => {
	// The mapper was written for the built-in provider and answers its id; the
	// shell keys the row and its API key on the configured name, so a custom
	// row must answer that name.
	const sources = customSources([
		{ provider: "myrouter", url: "https://gw.example.org/v1/usage?days=7", style: "usage_summary" },
	]);
	const usage = await sources.myrouter("sk-test", respond(summary([])), NOW);
	assert.ok(usage);
	assert.equal(usage.provider, "myrouter");
	// This payload carries an account user, so the mapper prefixed the user to
	// the plan; that label is the payload's, not a built-in provider name, and
	// stays exactly as reported.
	assert.equal(usage.plan, "root · 7d 152.7M tok · 1.2k req");

	// With no plan name and no account user the mapper falls back to the
	// built-in provider id; that is the one case a custom row renames, so the
	// plan line never advertises a provider the row does not target.
	const bare = await sources.myrouter("sk-test", respond({
		object: "usage_summary",
		window_days: 7,
		totals: { requests: 3, prompt_tokens: 1_000, completion_tokens: 500 },
		plan: null,
		quotas: [],
	}), NOW);
	assert.ok(bare);
	assert.equal(bare.provider, "myrouter");
	assert.equal(bare.plan, "myrouter · 7d 1.5k tok · 3 req");
});

test("a custom row answers its configured id in every style and keeps its own labels", async () => {
	const sources = customSources([
		{ provider: "router-a", url: "https://a.example/v1/key", style: "openrouter" },
		{ provider: "router-b", url: "https://b.example/v1/usage", style: "usage_summary" },
		{ provider: "router-c", url: "https://c.example/v1/usage", style: "opencode-go" },
	]);
	const openrouter = await sources["router-a"]("k", respond({ data: { limit: null, usage: 12.34, usage_daily: 0.56 } }), NOW);
	assert.ok(openrouter);
	assert.equal(openrouter.provider, "router-a");
	assert.equal(openrouter.plan, "router-a · $12.34 used · $0.56 today");

	// A payload that carries its own plan name never had a built-in name in
	// front of it, so the displayed plan text is exactly what the payload said.
	const summarized = await sources["router-b"]("k", respond(summary([], "basic")), NOW);
	assert.ok(summarized);
	assert.equal(summarized.provider, "router-b");
	assert.equal(summarized.plan, "basic · 7d 152.7M tok · 1.2k req");

	const opencode = await sources["router-c"]("k", respond({ label: "Go Plan", usage: { rolling: { percent: 40 } } }), NOW);
	assert.ok(opencode);
	assert.equal(opencode.provider, "router-c");
	assert.equal(opencode.plan, "Go Plan", "the opencode-style plan is the payload's own label");
});
