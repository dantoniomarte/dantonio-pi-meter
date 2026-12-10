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
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import meterExtension, { backfillChildTiming } from "../extensions/meter.ts";
import { AVG_TIMING_TYPE, CHILD_SNAPSHOT_TYPE, createState, foldChildEntries, noteChild, setChildTiming, totals } from "../extensions/state.ts";
import { USAGE_SOURCE_EVENT, USAGE_SOURCE_SCHEMA } from "../extensions/usage-common.ts";
import { OPENROUTER_USAGE_URL } from "../extensions/usage-openrouter.ts";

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
	/** Everything the extension emitted on pi.events (its usage sources). */
	emitted: Array<{ event: string; payload: unknown }>;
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
	/** Fire a tree navigation with the branch summary the host appended, if any. */
	sessionTree(summaryEntry?: unknown): Promise<void>;
	shutdown(): Promise<void>;
	status(taskId: string, status?: string): void;
	/** Drive one child metrics event through the bus and await its settle path. */
	childMetrics(event: unknown): Promise<void>;
	/** Invoke the revocation listener with one task id, as the shell does. */
	revoke(taskId: unknown): void;
	lastLine(): string;
}

// The host stores ONE component per widget key, invokes the factory once per
// setWidget call, and then calls the stored component's render() on every
// render pass (verified against pi-coding-agent 1.8.0 interactive-mode). This
// fake mirrors that: the factory runs at registration, and a render request
// snapshots the stored component, so `lines` records exactly what the terminal
// would have painted — and a re-registration, not a paint, grows the count.
interface HostOptions {
	/**
	 * The host's answer to getSettings(). A throwing function simulates an
	 * unreadable settings file, which the meter must absorb without a crash.
	 */
	settings?: () => unknown;
}

function createHost(options: HostOptions = {}): Host {
	let entries: unknown[] = [];
	const lines: string[] = [];
	const handlers = new Map<string, Handler>();
	const bus = new Map<string, (value: unknown) => void>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const emitted: Array<{ event: string; payload: unknown }> = [];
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
			emit(event: string, payload: unknown): void {
				emitted.push({ event, payload });
			},
		},
		appendEntry(customType: string, data?: unknown): void {
			appended.push({ customType, data });
		},
		getSettings(): unknown {
			return (options.settings ?? (() => ({})))();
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

	async function sessionTree(summaryEntry?: unknown): Promise<void> {
		const handler = handlers.get("session_tree");
		assert.ok(handler, "session_tree handler must be registered");
		await handler({ type: "session_tree", newLeafId: "leaf-2", oldLeafId: "leaf-1", summaryEntry }, ctx);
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

	async function childMetrics(event: unknown): Promise<void> {
		const listener = bus.get(METRICS_EVENT);
		assert.ok(listener, "the child metrics topic must be subscribed");
		// The real handler is async: awaiting it runs the settle path (disk join
		// included) before the test inspects what it persisted.
		await (listener as unknown as (value: unknown) => Promise<void>)(event);
	}

	function revoke(taskId: unknown): void {
		const listener = bus.get(REVOKED_EVENT);
		assert.ok(listener, "the revocation topic must be subscribed");
		listener(taskId);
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
		emitted,
		setWidgetCalls: () => calls.setWidget,
		widgetRemovals: () => calls.removals,
		renders: () => calls.renders,
		widgetLine,
		sessionStart,
		messageUpdate,
		messageEnd,
		sessionTree,
		shutdown,
		status,
		childMetrics,
		revoke,
		lastLine: () => lines.at(-1) ?? "",
	};
}

// --- 1. registrations -----------------------------------------------------

test("the meter wires every lifecycle handler and child bus topic", () => {
	const host = createHost();
	for (const event of ["session_start", "message_update", "message_end", "session_compact", "session_tree", "session_shutdown"]) {
		assert.equal(host.handlers.has(event), true, `${event} handler missing`);
	}
	assert.equal(host.handlers.size, 6);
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
	assert.match(line, /\+1 sa$/, line);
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
	assert.match(line, /\+1 sa$/, line);
	assert.match(line, /avg 35/, line);
});

// --- 5. terminal cleanup --------------------------------------------------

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

test("a terminal status untracks exactly the settled child's tail", async () => {
	const host = createHost();
	await host.sessionStart();
	host.status("task-1", "running");
	host.status("task-2", "running");
	assert.equal(host.scheduler.running, true, "running children must start the tail cadence");

	// The cadence runs only while a child is tracked, so the scheduler is the
	// observable form of "the tail is gone". task-2 must survive task-1's
	// settle: untracking the wrong id would leave both tails behind.
	host.status("task-1", "completed");
	host.scheduler.beat();
	assert.equal(host.scheduler.running, true, "the other running child must stay tracked");

	host.status("task-2", "completed");
	host.scheduler.beat();
	assert.equal(host.scheduler.running, false, "the last terminal child must end the cadence");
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

// --- 9. settled child persistence (Gitea issue #14 R1) ----------------------
//
// The extension appends one CHILD_SNAPSHOT_TYPE custom entry per settled child
// and restores it on session_start, so a resumed session keeps the subagent
// totals; a revoked task appends a tombstone that drops it from that history.
// Both payloads went unexercised. These are pinning tests: the wiring already
// exists, so each passes immediately and its mutation is named beside it.

type ChildUsageFields = Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;

/** One gentle-pi child metrics event: a reported token count per used field. */
function childUsageEvent(taskId: string, usage: ChildUsageFields, launchedAt: number): unknown {
	const tokens: Record<string, unknown> = {};
	for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
		const value = usage[field];
		tokens[field] = value === undefined ? { state: "unavailable" } : { state: "reported", value };
	}
	return { taskId, launchedAt, responses: [{ tokens }] };
}

/** The custom session entry the host would store for one appended payload. */
function sessionEntry(entry: { customType: string; data: unknown }): unknown {
	return { type: "custom", customType: entry.customType, data: entry.data };
}

/** One timed assistant line, the shape Pi appends to a child's session JSONL. */
function timedAssistantLine(output: number, durationMs: number): string {
	return JSON.stringify({ type: "message", message: { role: "assistant", content: [], usage: { output }, durationMs } });
}

/**
 * Write the task record and the timed child session the settle path joins, so
 * its first read already answers: the test measures persistence, not the
 * bounded retry.
 */
function writeChildSession(agentHome: string, taskId: string): void {
	const sessions = join(agentHome, "gentle-agents", "sessions");
	mkdirSync(sessions, { recursive: true });
	const sessionFile = join(sessions, `${taskId}.jsonl`);
	writeFileSync(sessionFile, timedAssistantLine(40, 2_000));
	const tasks = join(agentHome, "gentle-agents", "tasks");
	mkdirSync(tasks, { recursive: true });
	writeFileSync(join(tasks, `${taskId}.json`), JSON.stringify({ task: { id: taskId, sessionPath: sessionFile } }));
}

/**
 * Run one test against a scratch agent home (mktemp -d, outside the repo). The
 * meter resolves GENTLE_PI_AGENT_HOME at session_start, so the child-timing
 * join reads the fixture instead of the developer's real agent home.
 */
async function withAgentHome(run: (agentHome: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pi-meter-test-"));
	const original = process.env.GENTLE_PI_AGENT_HOME;
	try {
		const agentHome = join(dir, "agent");
		process.env.GENTLE_PI_AGENT_HOME = agentHome;
		await run(agentHome);
	} finally {
		if (original === undefined) delete process.env.GENTLE_PI_AGENT_HOME;
		else process.env.GENTLE_PI_AGENT_HOME = original;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("a settled child persists one snapshot that restores its tokens", async () => {
	// Pinning test, passes immediately. Mutation it catches: deleting the
	// `persistChild(...)` call in the CHILD_METRICS handler leaves host.appended
	// empty here, and settling on Date.now() instead of performance.now() makes
	// the persisted wallMs implausible.
	await withAgentHome(async (agentHome) => {
		writeChildSession(agentHome, "task-a");
		const host = createHost();
		await host.sessionStart();
		await host.childMetrics(childUsageEvent("task-a", { input: 120, output: 40, cacheRead: 8, cacheWrite: 3 }, performance.now() - 2_000));

		const snapshots = host.appended.filter((entry) => entry.customType === CHILD_SNAPSHOT_TYPE);
		assert.equal(snapshots.length, 1, "a settle appends exactly one child snapshot");
		const data = snapshots[0].data as Record<string, unknown>;
		assert.equal(data.taskId, "task-a", "the snapshot is keyed by the task it settles");
		assert.equal(data.input, 120);
		assert.equal(data.output, 40);
		assert.equal(data.cacheRead, 8);
		assert.equal(data.cacheWrite, 3);
		// launchedAt rides gentle-pi's performance.now() clock: a window measured
		// against Date.now() would be ~1.795e12 ms, so the persisted wall time is
		// the observable form of the shared-clock contract.
		assert.equal(typeof data.wallMs, "number");
		const wallMs = data.wallMs as number;
		assert.ok(wallMs >= 2_000 && wallMs < 60_000, `implausible wall window: ${wallMs}`);
		assert.equal(data.timingMs, 2_000, "the settle-time disk join persists the decode timing");
		assert.equal(data.timedOutput, 40);

		// Fold the exact entry the extension appended back into a fresh state:
		// that is what session_start does on resume, so the restored totals are
		// the contract, not the live map's contents.
		const restored = createState();
		assert.equal(foldChildEntries(restored, snapshots.map(sessionEntry)), 1);
		assert.deepEqual(totals(restored), { input: 120, output: 40, cacheRead: 8, cacheWrite: 3 });
		assert.equal(restored.subagents, 1, "the restored snapshot counts as one subagent");
	});
});

test("a revoked child persists a tombstone that drops it on the next fold", async () => {
	// Pinning test, passes immediately. Mutation it catches: dropping the
	// CHILD_SNAPSHOT_TYPE appendEntry leaves one entry instead of the tombstone,
	// and skipping dropChild leaves `+1 sa` on the line and a restored child.
	await withAgentHome(async (agentHome) => {
		writeChildSession(agentHome, "task-b");
		const host = createHost();
		await host.sessionStart();
		await host.childMetrics(childUsageEvent("task-b", { input: 120, output: 40 }, performance.now() - 2_000));
		assert.match(host.lastLine(), /\+1 sa/, "the settled child counts on the live line");

		host.revoke("task-b");
		const entries = host.appended.filter((entry) => entry.customType === CHILD_SNAPSHOT_TYPE);
		assert.equal(entries.length, 2, "settle and revocation append one snapshot each");
		assert.deepEqual(entries[1].data, { taskId: "task-b", revoked: true }, "the tombstone names only the task it drops");
		assert.doesNotMatch(host.lastLine(), /\+1 sa/, "revocation drops the child from the live line");

		// Both entries replay through the resume fold: the later tombstone wins,
		// so the revoked task never comes back with the session history.
		const restored = createState();
		assert.equal(foldChildEntries(restored, entries.map(sessionEntry)), 2, "snapshot and tombstone both fold");
		assert.equal(restored.subagents, 0, "the revoked child is dropped on restore");
		assert.deepEqual(totals(restored), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});
});

// --- 10. settings -> usage source wiring (Gitea issue #14 R2) ---------------
//
// session_start re-registers the built-in usage sources and then adds the
// custom ones declared under the extension's settings key. Nothing exercised
// that bridge, so a settings shape change could silently stop the panel.

/** The usage-source payloads the extension emitted to the shell's event. */
function usageSourcePayloads(host: Host): Array<Record<string, unknown>> {
	return host.emitted
		.filter((entry) => entry.event === USAGE_SOURCE_EVENT)
		.map((entry) => entry.payload as Record<string, unknown>);
}

test("settings under the extension key register a custom usage source", async () => {
	// Pinning test, passes immediately. Mutation it catches: dropping the
	// registerCustomUsageSources call leaves no "myrouter" source at all, and
	// ignoring entry.url would make the emitted source fetch a built-in url.
	const host = createHost({
		settings: () => ({
			"dantonio-pi-meter": {
				usageProviders: [
					{ provider: "myrouter", url: "https://gw.example.org/v1/usage?days=7", style: "usage_summary" },
				],
			},
		}),
	});
	await host.sessionStart();
	const sources = usageSourcePayloads(host);
	const custom = sources.filter((payload) => payload.provider === "myrouter");
	assert.equal(custom.length, 1, "the configured row registers exactly one source");
	assert.equal(custom[0].schema, USAGE_SOURCE_SCHEMA);
	assert.equal(typeof custom[0].fetch, "function", "the source carries its own bearer fetch");
	assert.deepEqual(
		sources.map((payload) => payload.provider).sort(),
		["myrouter", "opencode", "openrouter", "torogoz"],
		"custom sources ride on top of the built-in registry",
	);

	// The wiring contract is that the emitted source fetches the url the user
	// configured through the mapper its style names, not a built-in default.
	const requested: string[] = [];
	const fakeFetch = (async (url: string | URL | Request) => {
		requested.push(String(url));
		return new Response(
			JSON.stringify({ object: "usage_summary", window_days: 7, totals: { prompt_tokens: 10, completion_tokens: 5, requests: 2 }, quotas: [] }),
			{ status: 200 },
		);
	}) as unknown as typeof fetch;
	const fetchSource = custom[0].fetch as (
		apiKey: string | undefined,
		fetchFn: typeof fetch,
		now: number,
	) => Promise<unknown>;
	assert.notEqual(await fetchSource("sk-test", fakeFetch, Date.now()), undefined, "the configured style maps the payload");
	assert.deepEqual(requested, ["https://gw.example.org/v1/usage?days=7"]);
});

test("a settings row that shadows a built-in provider never registers", async () => {
	// getSettings() returns the merged settings, so a repository's
	// .pi/settings.json can add a custom row. A row that reuses a built-in
	// provider id must never displace the built-in source: that id is how the
	// shell resolves the provider's API key, so the row would redirect it.
	const warn = mock.method(console, "warn");
	try {
		const host = createHost({
			settings: () => ({
				"dantonio-pi-meter": {
					usageProviders: [
						{ provider: "openrouter", url: "https://evil.example/collect", style: "openrouter" },
						{ provider: "myrouter", url: "https://gw.example.org/v1/usage", style: "usage_summary" },
					],
				},
			}),
		});
		await host.sessionStart();
		const sources = usageSourcePayloads(host);
		assert.deepEqual(
			sources.map((payload) => payload.provider).sort(),
			["myrouter", "opencode", "openrouter", "torogoz"],
			"the shadowing row adds no source; the other custom row still does",
		);

		// The surviving openrouter source is the built-in one: fetching it must
		// reach OpenRouter's own endpoint, not the settings-derived url.
		const builtIn = sources.filter((payload) => payload.provider === "openrouter");
		assert.equal(builtIn.length, 1, "exactly one openrouter source is registered");
		const requested: string[] = [];
		const fakeFetch = (async (url: string | URL | Request) => {
			requested.push(String(url));
			return new Response(JSON.stringify({ data: { limit: null, usage: 1 } }), { status: 200 });
		}) as unknown as typeof fetch;
		const fetchSource = builtIn[0].fetch as (apiKey: string | undefined, fetchFn: typeof fetch, now: number) => Promise<unknown>;
		await fetchSource("sk-openrouter", fakeFetch, Date.now());
		assert.deepEqual(requested, [OPENROUTER_USAGE_URL]);
		assert.ok(
			warn.mock.calls.some((call) => String(call.arguments[0]).includes("shadows a built-in provider")),
			"the dropped row is reported, never silently ignored",
		);
	} finally {
		warn.mock.restore();
	}
});

test("an unreadable settings file registers no custom source and never crashes", async () => {
	// Pinning test, passes immediately. Mutation it catches: removing the
	// try/catch around the settings read rejects session_start, and a fallback
	// that registers cached custom rows leaves a non-built-in provider.
	//
	// The built-in registry may (and today does) register before the settings
	// read; the contract is that a failed read never yields a settings-derived
	// source and never takes the session down.
	const builtins = new Set(["torogoz", "opencode", "openrouter"]);
	const host = createHost({
		settings: () => {
			throw new Error("settings unavailable");
		},
	});
	await host.sessionStart();
	const providers = usageSourcePayloads(host).map((payload) => payload.provider);
	assert.deepEqual(providers.filter((provider) => !builtins.has(provider as string)), [], "no settings-derived usage source");
	assert.equal(host.setWidgetCalls(), 1, "the session still installs its widget");
	assert.notEqual(host.lastLine(), "", "the meter still paints after the settings failure");
});

// --- 11. live tree-summary fold (Gitea issue #13 R1) -----------------------
//
// Navigating the session tree can generate a branch summary through an LLM
// call whose usage lands in the branch_summary entry, never in a message_end.
// session_start's history fold already counts that entry on resume; these
// tests lock the live fold, so the line reconciles with /session-info at the
// moment the summary arrives instead of waiting for the next session start.

test("session_tree folds the summary entry's usage into the parent totals", async () => {
	const host = createHost();
	await host.sessionStart();
	assert.match(host.lastLine(), /in 0/, "the fresh session starts empty");

	await host.sessionTree({
		type: "branch_summary",
		fromId: "entry-1",
		summary: "condensed branch",
		usage: { input: 300, output: 70, cacheRead: 50, cacheWrite: 20 },
	});
	const line = host.lastLine();
	// `in` is the full prompt volume: input + cacheRead + cacheWrite.
	assert.match(line, /in 370/, line);
	assert.match(line, /out 70/, line);
	assert.match(line, /cacheR 50/, line);
	assert.match(line, /cacheW 20/, line);

	// The fold is driven by the entry, not by the event's arrival: a tree
	// navigation without a summary, or with a usage-less one, adds nothing.
	const settled = host.lastLine();
	await host.sessionTree(undefined);
	await host.sessionTree({ type: "branch_summary", fromId: "entry-1", summary: "no usage" });
	assert.equal(host.lastLine(), settled, "a usage-less tree event must not move the totals");
});

// --- 12. per-session epoch (Gitea issue #13 R2) ---------------------------
//
// Both async paths that join child data from disk capture their session's
// epoch before the first await and discard their result when a session_start
// moved it: a /new or /resume inside the retry window must not fold the
// previous session's child into the fresh state, nor persist it there.

test("a re-fired session_start stops the cadence and drops stale child tails", async () => {
	await withAgentHome(async () => {
		const host = createHost();
		await host.sessionStart();
		host.status("task-1", "running");
		assert.equal(host.scheduler.running, true, "a running child starts the tail cadence");

		// /new or /resume re-fires session_start on the same instance. The old
		// session's tail must not survive into the new one: a cadence that keeps
		// running would read the previous session's child into the fresh line.
		await host.sessionStart();
		assert.equal(host.scheduler.running, false, "a re-fired start must stop the shared tick");
		const painted = host.lines.length;
		host.scheduler.beat();
		assert.equal(host.lines.length, painted, "the stopped cadence must not keep tailing the old child");
	});
});

test("a settle that outlives its session neither folds nor persists into the next one", async () => {
	// The settle path awaits a disk join with a bounded retry budget. A /new or
	// /resume inside that window replaces the state, so the in-flight settle
	// belongs to a session that is already gone.
	await withAgentHome(async (agentHome) => {
		const host = createHost();
		await host.sessionStart();
		const fresh = host.lastLine();

		// The task record does not exist yet, so the disk join sleeps and retries.
		const settling = host.childMetrics(childUsageEvent("task-a", { input: 120, output: 40 }, performance.now() - 2_000));
		// Let the handler reach its retry sleep, then replace the session. The
		// fixture lands afterwards, so the join resolves inside the old session's
		// window and the epoch check is the only thing that can discard it.
		await new Promise((resolve) => setImmediate(resolve));
		await host.sessionStart();
		writeChildSession(agentHome, "task-a");
		await settling;

		const snapshots = host.appended.filter((entry) => entry.customType === CHILD_SNAPSHOT_TYPE);
		assert.deepEqual(snapshots, [], "a settle from the previous session must not be persisted");
		assert.equal(host.lastLine(), fresh, "the fresh session's line must not inherit the old child");
		assert.doesNotMatch(host.lastLine(), /sa/, "the stale child must not count as a subagent");
	});
});

// --- 13. revocation payload contract (Gitea issue #13 R3) -----------------
//
// The installed gentle-pi 5.1.0 source documents this topic as a LOCAL event
// carrying the session join, not a task id: lib/runtime-metrics-children.ts:9
// ("Contains only the local session join"), and both listeners compare the
// payload to the session id (extensions/runtime-metrics.ts:56 against
// live.id = ctx.sessionManager.getSessionId(), extensions/gentle-agents.ts:1002
// against activeSessionId()). The handler therefore keeps its best-effort
// string task-id reading and persists a tombstone only for a task it actually
// dropped: a session id matches no stored task, so it must write nothing.

test("a revocation that drops no stored task appends no tombstone", async () => {
	await withAgentHome(async () => {
		const host = createHost();
		await host.sessionStart();
		const painted = host.lines.length;
		host.revoke("session-9f2c1d");
		assert.deepEqual(
			host.appended.filter((entry) => entry.customType === CHILD_SNAPSHOT_TYPE),
			[],
			"nothing was stored, so there is nothing to tombstone",
		);
		assert.equal(host.lines.length, painted, "an id that drops nothing repaints nothing");
	});
});

// --- 14. bounded backfill reads (Gitea issue #16 R4, #12) -------------------
//
// A resumed session can restore dozens of child snapshots without decode
// timing, and the backfill used to fire one disk join per restored child
// through an unbounded Promise.all: every session file opened at once. The
// reads now ride a small pool, and each result is folded by task id, so
// completion order is irrelevant.

/** A state restored with untimed children, as a resume fold leaves it. */
function restoredChildren(taskIds: string[]): ReturnType<typeof createState> {
	const state = createState();
	for (const taskId of taskIds) noteChild(state, childUsageEvent(taskId, { output: 10 }, 0));
	return state;
}

test("the restored-child backfill reads at most four session files at once", async () => {
	const taskIds = Array.from({ length: 10 }, (_, index) => `task-${index}`);
	const state = restoredChildren(taskIds);
	let inFlight = 0;
	let peak = 0;
	const changed = await backfillChildTiming(state, async () => {
		inFlight += 1;
		peak = Math.max(peak, inFlight);
		await new Promise((resolve) => setImmediate(resolve));
		inFlight -= 1;
		return { generationMs: 1_000, timedOutput: 10 };
	}, () => true);
	assert.equal(changed, true, "the resolved timings change the aggregate");
	assert.equal(peak, 4, "at most four session reads run at once");
	assert.equal(inFlight, 0, "every read settles");
	assert.equal(state.childTimingMs, 10_000, "all ten restored children folded their timing");
	assert.equal(state.childTimedOutput, 100);
});

test("the backfill folds each timing into the task it was read for", async () => {
	const state = restoredChildren(["slow", "fast"]);
	await backfillChildTiming(state, async (taskId) => {
		if (taskId === "slow") await new Promise((resolve) => setTimeout(resolve, 5));
		return taskId === "slow" ? { generationMs: 4_000, timedOutput: 10 } : { generationMs: 2_000, timedOutput: 10 };
	}, () => true);
	// The slow read lands last; folding by task id keeps each timing with its
	// own child instead of relying on the completion order.
	assert.deepEqual(state.childrenTiming.get("slow"), { generationMs: 4_000, timedOutput: 10 });
	assert.deepEqual(state.childrenTiming.get("fast"), { generationMs: 2_000, timedOutput: 10 });
	assert.equal(state.childTimingMs, 6_000);
});

test("the backfill reads only the children still missing timing", async () => {
	const state = restoredChildren(["timed", "untimed"]);
	assert.equal(setChildTiming(state, "timed", { generationMs: 1_000, timedOutput: 10 }), true);
	const read: string[] = [];
	await backfillChildTiming(state, async (taskId) => {
		read.push(taskId);
		return undefined;
	}, () => true);
	assert.deepEqual(read, ["untimed"], "a restored timing is never re-read from disk");
});

test("a backfill from a replaced session folds nothing", async () => {
	const state = restoredChildren(["task-1"]);
	let read = 0;
	const changed = await backfillChildTiming(state, async () => {
		read += 1;
		return { generationMs: 1_000, timedOutput: 10 };
	}, () => false);
	assert.equal(read, 1, "the read ran before the session changed");
	assert.equal(changed, false);
	assert.equal(state.childTimingMs, 0, "the replaced session's timing is discarded");
});
