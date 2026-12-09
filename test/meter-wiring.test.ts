// Wiring tests for the meter extension lifecycle (Gitea issue #3).
//
// meter.ts is the package entry and, before the 2026-12-09 audit, no test
// imported it: the stopTick() bug (a parent message_end killing the interval
// that also drives child tails) shipped green. These tests drive the real
// handlers with a fake host and an injected tick scheduler, so cadence effects
// are observable without a TUI, a real clock, or a running child.
//
// RED-first contract: this file was written before R1-R4 landed; the failures
// recorded in odd/tasks/audit-fixes.md are the regressions it locks down.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import meterExtension from "../extensions/meter.ts";
import { AVG_TIMING_TYPE, CHILD_SNAPSHOT_TYPE } from "../extensions/state.ts";

const STATUS_EVENT = "gentle-pi:notification:source";
const METRICS_EVENT = "gentle:runtime-metrics:child/v1";
const REVOKED_EVENT = "gentle:runtime-metrics:revoked/v1";

// The scheduler contract the extension must accept. Declared structurally so
// this file also typechecks against the pre-fix single-argument entry point.
interface TickSchedulerLike {
	start(callback: () => void, ms: number): unknown;
	stop(handle: unknown): void;
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

class FakeScheduler implements TickSchedulerLike {
	starts = 0;
	stops = 0;
	private callback: (() => void) | undefined;

	start(callback: () => void): unknown {
		this.starts += 1;
		this.callback = callback;
		return { beat: this.starts };
	}

	stop(): void {
		this.stops += 1;
		this.callback = undefined;
	}

	get running(): boolean {
		return this.callback !== undefined;
	}

	/** One 250 ms cadence beat. */
	beat(): void {
		this.callback?.();
	}
}

interface Host {
	ctx: ExtensionContext;
	scheduler: FakeScheduler;
	handlers: Map<string, Handler>;
	bus: Map<string, (value: unknown) => void>;
	lines: string[];
	appended: Array<{ customType: string; data: unknown }>;
	/** setWidget calls that installed content (a removal passes undefined). */
	setWidgetCalls(): number;
	/** setWidget(WIDGET_KEY, undefined) removals. */
	widgetRemovals(): number;
	/** tui.requestRender() calls seen by the installed widget. */
	renders(): number;
	/** Render the stored component now, as the TUI render loop would. */
	widgetLine(width?: number): string;
	sessionStart(entries?: unknown[]): Promise<void>;
	messageUpdate(delta?: string): Promise<void>;
	messageEnd(event: unknown): Promise<void>;
	shutdown(): Promise<void>;
	status(taskId: string, status?: string): void;
	lastLine(): string;
}

// The host stores ONE component per widget key, invokes the factory once per
// setWidget call, and then calls the stored component's render() on every
// render pass (verified against pi-coding-agent 1.8.0 interactive-mode). This
// fake mirrors that: the factory runs at registration, and a render request
// snapshots the stored component, so `lines` records exactly what the terminal
// would have painted — and a re-registration, not a paint, grows the count.
function createHost(): Host {
	let entries: unknown[] = [];
	const lines: string[] = [];
	const handlers = new Map<string, Handler>();
	const bus = new Map<string, (value: unknown) => void>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const widgets = new Map<string, { render(width: number): string[] }>();
	const calls = { setWidget: 0, removals: 0, renders: 0 };
	const theme = { fg: (_color: string, text: string): string => text };

	function snapshot(): void {
		for (const component of widgets.values()) lines.push(component.render(1000).join("\n"));
	}

	const tui = {
		requestRender(): void {
			calls.renders += 1;
			snapshot();
		},
	};

	function makeCtx(): ExtensionContext {
		return {
			hasUI: true,
			ui: {
				setWidget(key: string, content: unknown): void {
					if (content === undefined) {
						calls.removals += 1;
						widgets.delete(key);
						return;
					}
					calls.setWidget += 1;
					if (typeof content === "string") {
						widgets.set(key, { render: () => [content] });
						return;
					}
					if (Array.isArray(content)) {
						const rows = content as string[];
						widgets.set(key, { render: () => rows });
						return;
					}
					const factory = content as (
						host: unknown,
						colors: { fg(color: string, text: string): string },
					) => { render(width: number): string[] };
					widgets.set(key, factory(tui, theme));
				},
			},
			sessionManager: { getEntries: () => entries },
		} as unknown as ExtensionContext;
	}

	let ctx = makeCtx();

	const pi = {
		on(event: string, handler: Handler): void {
			handlers.set(event, handler);
		},
		events: {
			on(event: string, handler: (value: unknown) => void): void {
				bus.set(event, handler);
			},
			emit(): void {},
		},
		appendEntry(customType: string, data?: unknown): void {
			appended.push({ customType, data });
		},
		getSettings(): Record<string, unknown> {
			return {};
		},
	} as unknown as ExtensionAPI;

	const scheduler = new FakeScheduler();
	meterExtension(pi, scheduler);

	async function sessionStart(nextEntries: unknown[] = []): Promise<void> {
		entries = nextEntries;
		// Every session_start carries its own context: the widget is per-session
		// UI state, so a fresh ctx is what a re-fired session_start really gets.
		ctx = makeCtx();
		const handler = handlers.get("session_start");
		assert.ok(handler, "session_start handler must be registered");
		await handler({ type: "session_start", reason: "startup" }, ctx);
	}

	async function messageUpdate(delta = "x"): Promise<void> {
		const handler = handlers.get("message_update");
		assert.ok(handler, "message_update handler must be registered");
		await handler(
			{ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta } },
			ctx,
		);
	}

	async function messageEnd(event: unknown): Promise<void> {
		const handler = handlers.get("message_end");
		assert.ok(handler, "message_end handler must be registered");
		await handler(event, ctx);
	}

	async function shutdown(): Promise<void> {
		const handler = handlers.get("session_shutdown");
		assert.ok(handler, "session_shutdown handler must be registered");
		await handler({ type: "session_shutdown" }, ctx);
	}

	function widgetLine(width = 1000): string {
		assert.equal(widgets.size, 1, "the meter must keep exactly one widget installed");
		const [component] = widgets.values();
		return component.render(width).join("\n");
	}

	function status(taskId: string, statusValue?: string): void {
		const listener = bus.get(STATUS_EVENT);
		assert.ok(listener, "the child status topic must be subscribed");
		listener({ taskId, status: statusValue });
	}

	return {
		get ctx() {
			return ctx;
		},
		scheduler,
		handlers,
		bus,
		lines,
		appended,
		setWidgetCalls: () => calls.setWidget,
		widgetRemovals: () => calls.removals,
		renders: () => calls.renders,
		widgetLine,
		sessionStart,
		messageUpdate,
		messageEnd,
		shutdown,
		status,
		lastLine: () => lines.at(-1) ?? "",
	};
}

// --- 1. registrations -----------------------------------------------------

test("the meter wires every lifecycle handler and child bus topic", () => {
	const host = createHost();
	for (const event of ["session_start", "message_update", "message_end", "session_compact", "session_shutdown"]) {
		assert.equal(host.handlers.has(event), true, `${event} handler missing`);
	}
	assert.equal(host.handlers.size, 5);
	for (const topic of [STATUS_EVENT, METRICS_EVENT, REVOKED_EVENT]) {
		assert.equal(host.bus.has(topic), true, `${topic} subscription missing`);
	}
	assert.equal(host.bus.size, 3);
});

// --- 2. one tick drives both the parent and the child tails ---------------

test("message_end keeps the child tail's tick alive", async () => {
	const host = createHost();
	await host.sessionStart();
	host.status("task-1", "running");
	assert.equal(host.scheduler.starts, 1);
	assert.equal(host.scheduler.running, true);

	// The parent response ends here. Only its live segment settles; the child
	// tail must keep its cadence instead of being frozen by stopTick().
	await host.messageEnd({
		type: "message_end",
		message: { role: "assistant", usage: { input: 10, output: 5 } },
	});
	assert.equal(host.scheduler.stops, 0, "message_end must not stop the shared tick");
	assert.equal(host.scheduler.running, true);

	// The child settles: the next beat sees no stream and stops itself.
	host.status("task-1", "completed");
	host.scheduler.beat();
	assert.equal(host.scheduler.stops, 1);
	assert.equal(host.scheduler.running, false);
});

// --- 3. independent folds -------------------------------------------------

test("session_start restores every source when one fold throws", async () => {
	const host = createHost();
	const hostile = {
		type: "message",
		get message(): never {
			throw new Error("hostile entry");
		},
	};
	await host.sessionStart([
		hostile,
		{ type: "custom", customType: CHILD_SNAPSHOT_TYPE, data: { taskId: "task-1", output: 600, wallMs: 2_000, timingMs: 2_000, timedOutput: 100 } },
		{ type: "custom", customType: AVG_TIMING_TYPE, data: { generationMs: 1_000, timedOutput: 50 } },
	]);
	const line = host.lastLine();
	// Parent fold throws first; child and timing folds must still run.
	assert.match(line, /out 600/, line);
	assert.match(line, /\+1 sa @300/, line);
	assert.match(line, /avg 50/, line);
});

// --- 4. session_start reset ----------------------------------------------

test("a re-fired session_start replaces totals instead of stacking them", async () => {
	const host = createHost();
	const entries = [
		{ type: "message", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 } } },
		{ type: "custom", customType: CHILD_SNAPSHOT_TYPE, data: { taskId: "task-1", output: 20, wallMs: 1_000, timingMs: 1_000, timedOutput: 20 } },
		{ type: "custom", customType: AVG_TIMING_TYPE, data: { generationMs: 1_000, timedOutput: 50 } },
	];
	await host.sessionStart(entries);
	assert.match(host.lastLine(), /in 100/);
	assert.match(host.lastLine(), /out 70/);
	assert.match(host.lastLine(), /\+1 sa/);

	// A reload re-fires session_start on the same instance: the same history
	// must replace the totals, never add to them.
	await host.sessionStart(entries);
	const line = host.lastLine();
	assert.match(line, /in 100/, line);
	assert.match(line, /out 70/, line);
	assert.match(line, /\+1 sa/, line);
});

test("the first session_start restores the session exactly once", async () => {
	const host = createHost();
	await host.sessionStart([
		{ type: "message", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 } } },
		{ type: "custom", customType: CHILD_SNAPSHOT_TYPE, data: { taskId: "task-1", output: 20, wallMs: 1_000, timingMs: 1_000, timedOutput: 20 } },
		{ type: "custom", customType: AVG_TIMING_TYPE, data: { generationMs: 1_000, timedOutput: 50 } },
	]);
	const line = host.lastLine();
	assert.match(line, /in 100/, line);
	assert.match(line, /out 70/, line);
	assert.match(line, /\+1 sa @20/, line);
	assert.match(line, /avg 35/, line);
});

// --- 5. terminal cleanup above the agent-home guard -----------------------

test("a non-running status with an unseen spelling ends the child tail", async () => {
	const host = createHost();
	await host.sessionStart();
	host.status("task-1", "running");
	const before = host.lines.length;

	// The host's vocabulary is not fixed: anything outside the running set
	// must untrack (and repaint), not fall through to another track() no-op.
	host.status("task-1", "aborted");
	assert.ok(host.lines.length > before, "an untracked tail must repaint immediately");
	host.scheduler.beat();
	assert.equal(host.scheduler.running, false);
});

test("terminal-status cleanup runs above the agent-home guard", () => {
	// Ordering is asserted statically: a tracked tail implies a resolved agent
	// home, so the guard is unreachable from behavior exactly when an early
	// status event is the one that must clean up.
	const source = readFileSync(new URL("../extensions/meter.ts", import.meta.url), "utf8");
	const start = source.indexOf("pi.events?.on?.(CHILD_STATUS_EVENT");
	const end = source.indexOf("pi.events?.on?.(CHILD_METRICS_EVENT");
	assert.ok(start >= 0, "the child status subscription must exist");
	assert.ok(end > start, "the child metrics subscription must follow it");
	const handler = source.slice(start, end);
	const untrackAt = handler.indexOf("tails.untrack(");
	const guardAt = handler.indexOf("agentHome === undefined");
	assert.ok(untrackAt >= 0, "the status handler must untrack dead tails");
	assert.ok(guardAt >= 0, "tracking must stay guarded on a resolved agent home");
	assert.ok(untrackAt < guardAt, "untrack must run before the agent-home guard");
});

// --- 6. status vocabulary -------------------------------------------------

test("known running statuses start a child tail", async () => {
	for (const status of ["queued", "running", "waiting"]) {
		const host = createHost();
		await host.sessionStart();
		const before = host.lines.length;
		host.status("task-1", status);
		assert.equal(host.lines.length, before + 1, `status ${status} must start a tail`);
	}
});

test("known terminal statuses stop the child tail", async () => {
	for (const status of ["completed", "failed", "cancelled", "timed_out"]) {
		const host = createHost();
		await host.sessionStart();
		host.status("task-1", "running");
		const before = host.lines.length;
		host.status("task-1", status);
		assert.equal(host.lines.length, before + 1, `status ${status} must untrack the tail`);
	}
});

// --- 7. growth: timing cadence and one widget per session (Gitea #7) -------

test("timing persists on a cadence instead of once per response", async (t) => {
	// A deterministic clock: every timed response spans exactly one tick, so the
	// cumulative timing is always persistable and the cadence count is the only
	// variable under test.
	t.mock.timers.enable({ apis: ["Date"] });
	const host = createHost();
	await host.sessionStart();
	const timingEntries = (): number => host.appended.filter((entry) => entry.customType === AVG_TIMING_TYPE).length;

	async function timedResponse(): Promise<void> {
		await host.messageUpdate("streaming tokens ");
		t.mock.timers.tick(250);
		await host.messageEnd({ type: "message_end", message: { role: "assistant", usage: { output: 10 } } });
	}

	for (let response = 0; response < 10; response += 1) await timedResponse();
	assert.equal(timingEntries(), 1, "ten timed responses must ride one cadence entry, not ten");

	for (let response = 0; response < 5; response += 1) await timedResponse();
	assert.equal(timingEntries(), 1, "the cadence only persists on its next multiple of ten");

	await host.shutdown();
	assert.equal(timingEntries(), 2, "session_shutdown flushes the cumulative timing");
});

test("the widget is registered once per session, not per paint", async (t) => {
	t.mock.timers.enable({ apis: ["Date"] });
	const host = createHost();
	await host.sessionStart();
	assert.equal(host.setWidgetCalls(), 1, "session_start installs the widget exactly once");
	const settled = host.widgetLine();

	// The parent streams: every cadence beat repaints a different live rate.
	await host.messageUpdate("x".repeat(400));
	t.mock.timers.tick(250);
	host.scheduler.beat();
	assert.equal(host.setWidgetCalls(), 1, "a paint must request a render, never re-register the widget");
	const first = host.widgetLine();
	assert.notEqual(first, settled, "the live line must repaint while the parent streams");

	for (let beat = 0; beat < 3; beat += 1) {
		await host.messageUpdate("xxxx");
		t.mock.timers.tick(250);
		host.scheduler.beat();
	}
	assert.equal(host.setWidgetCalls(), 1, "the registration count must not grow with the paint count");
	// One component instance, rendered before and after the line moved: if the
	// factory had captured the line, both renders would show the same text.
	const late = host.widgetLine();
	assert.notEqual(late, first, "the installed component renders the mutable line, not its captured copy");
	assert.equal(late, host.lastLine(), "the last render pass painted the current line");
	assert.ok(host.renders() > 3, "every changing paint must request a render");

	// A new session arrives with a new context: it needs its own registration.
	await host.sessionStart();
	assert.equal(host.setWidgetCalls(), 2, "a new session context gets its own registration");

	await host.shutdown();
	assert.equal(host.widgetRemovals(), 1, "session_shutdown must remove the widget it installed");
});

// --- 8. settle path validates before awaiting (Gitea issue #6) --------------

test("a child metrics event without a task id settles without a retry wait", { timeout: 1_000 }, async () => {
	const host = createHost();
	await host.sessionStart();
	const listener = host.bus.get(METRICS_EVENT);
	assert.ok(listener, "the child metrics topic must be subscribed");
	assert.notEqual(host.lastLine(), "", "session_start must still paint the line");
	const before = host.lines.length;
	// The handler is async: awaiting it runs the real settle path. Before the
	// validation gate it awaited readChildTimingRetried(undefined), which slept
	// 9 x 150 ms on an impossible id, so the 1 s test timeout was the RED.
	await (listener as unknown as (value: unknown) => Promise<void>)({ responses: [] });
	assert.equal(host.lines.length, before, "a task-less event folds nothing and repaints nothing");
});
