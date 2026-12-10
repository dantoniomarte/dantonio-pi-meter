/**
 * dantonio-pi-meter — one subtle line above the editor.
 *
 * Shows session totals (orchestrator + settled subagents) for input, output,
 * cache read and cache write, plus a live tokens/second, a session average,
 * and the settled-subagent task throughput beside the count marker.
 *
 * Render cost: the widget is registered once per session, and its component
 * reads a mutable line, so a paint never re-registers it. The line is rebuilt
 * at most 4 times per second while the parent streams, once when a response or
 * subagent settles, and never on a clock; a rebuild only mutates the line and
 * requests a render, and the TUI diffs by line, so an unchanged string writes
 * nothing to the terminal.
 *
 * Subagent tokens are persisted as custom session entries at settle time and
 * restored on session start, so resume and reload keep the child totals.
 */

import { truncateToWidth } from "@earendil-works/pi-tui";
import type {
	ExtensionAPI,
	ExtensionContext,
	MessageEndEvent,
	MessageUpdateEvent,
	SessionCompactEvent,
	SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import { addUsage, renderLine } from "./format.ts";
import { readChildSessionPath, readChildTimingRetried, resolveAgentHome } from "./child-sessions.ts";
import { LiveChildTails } from "./child-live.ts";
import { registerUsageSources } from "./usage-registry.ts";
import { customUsageProviders, registerCustomUsageSources } from "./usage-custom.ts";
import {
	CHILD_SNAPSHOT_TYPE,
	createState,
	dropChild,
	endParentResponse,
	foldChildEntries,
	foldEntries,
	foldTimingEntries,
	noteChild,
	noteDelta,
	persistTiming,
	rates,
	resetState,
	totals,
	type ChildSnapshotData,
	type ChildTiming,
	type MeterState,
	setChildTiming,
} from "./state.ts";

const WIDGET_KEY = "dantonio-pi-meter";
const TICK_MS = 250;
/** Timing entries ride a cadence: one per TIMING_PERSIST_CADENCE timed responses, always flushed on shutdown. */
const TIMING_PERSIST_CADENCE = 10;
/** Backfilled child reads in flight at once; each one opens a session file. */
const BACKFILL_CONCURRENCY = 4;

/** One child's decode-timing read: the backfill's only I/O, injectable for tests. */
export type ChildTimingReader = (taskId: string) => Promise<ChildTiming | undefined>;

/**
 * Tick source for the live line. Injectable so wiring tests can drive the
 * cadence deterministically; the default is the host process's setInterval.
 */
export interface TickScheduler {
	start(callback: () => void, ms: number): unknown;
	stop(handle: unknown): void;
}

const defaultTickScheduler: TickScheduler = {
	start(callback, ms) {
		return setInterval(callback, ms);
	},
	stop(handle) {
		clearInterval(handle as ReturnType<typeof setInterval>);
	},
};

/**
 * Children restored from older snapshots may carry no decode timing; read it
 * from their session JSONL once at session start, never blocking the line.
 * These tasks settled long ago, so the reads run single-attempt: the task
 * record is long written, and retrying would only add latency to the paint.
 *
 * The reads ride a small pool rather than an unbounded Promise.all: a resumed
 * session can restore dozens of children, and opening every session file at
 * once is a burst the line never needed. Results are folded by task id, so
 * completion order is irrelevant; a failed read leaves its child untimed
 * instead of failing the rest. The caller's `isCurrent` check discards the
 * reads if the session was replaced while they ran.
 */
export async function backfillChildTiming(
	state: MeterState,
	readTiming: ChildTimingReader,
	isCurrent: () => boolean,
): Promise<boolean> {
	const pending = [...state.children.keys()].filter((taskId) => !state.childrenTiming.has(taskId));
	const results: Array<{ taskId: string; timing?: ChildTiming }> = [];
	let cursor = 0;
	const worker = async (): Promise<void> => {
		while (cursor < pending.length) {
			const taskId = pending[cursor]!;
			cursor += 1;
			const timing = await readTiming(taskId).catch(() => undefined);
			results.push({ taskId, timing });
		}
	};
	const workers = Math.min(BACKFILL_CONCURRENCY, pending.length);
	await Promise.all(Array.from({ length: workers }, () => worker()));
	// The session can be replaced while the reads run: a /new or /resume already
	// reset the state, so folding now would resurrect the previous session's
	// children into the fresh one.
	if (!isCurrent()) return false;
	let changed = false;
	for (const { taskId, timing } of results) {
		// The task can be revoked while we read; re-check before folding.
		if (timing && setChildTiming(state, taskId, timing)) changed = true;
	}
	return changed;
}

interface ChildMetricsEvent {
	taskId: string;
	launchedAt?: number;
	responses: unknown[];
}

const CHILD_METRICS_EVENT = "gentle:runtime-metrics:child/v1";
/** Settle-time retry budget: the task record lands a beat after the metrics event. */
const TIMING_SETTLE_RETRIES = 10;
const CHILD_METRICS_REVOKED = "gentle:runtime-metrics:revoked/v1";

/** gentle-pi's task-status notification: the only launch/run signal on the bus. */
interface ChildStatusEvent {
	taskId?: string;
	status?: string;
	event?: string;
}
const CHILD_STATUS_EVENT = "gentle-pi:notification:source";
/** Statuses that mean the child is still producing; every other spelling ends its tail. */
const CHILD_RUNNING_STATUSES = new Set(["queued", "running", "waiting"]);

function persistChild(state: MeterState, taskId: string, appendEntry: (customType: string, data?: unknown) => void): void {
	const snapshot = state.children.get(taskId);
	if (!snapshot) return;
	const data: ChildSnapshotData = {
		taskId,
		input: snapshot.input,
		output: snapshot.output,
		cacheRead: snapshot.cacheRead,
		cacheWrite: snapshot.cacheWrite,
	};
	const wallMs = state.childrenMs.get(taskId);
	if (wallMs !== undefined) data.wallMs = wallMs;
	const timing = state.childrenTiming.get(taskId);
	if (timing) {
		data.timingMs = timing.generationMs;
		data.timedOutput = timing.timedOutput;
	}
	try {
		appendEntry(CHILD_SNAPSHOT_TYPE, data);
	} catch {
		// Persistence is best-effort; the live line stays correct.
	}
}

export default function meterExtension(pi: ExtensionAPI, scheduler: TickScheduler = defaultTickScheduler): void {
	const state = createState();
	let ctx: ExtensionContext | undefined;
	/** The line the installed widget renders; paint mutates it in place. */
	let currentLine = "";
	/** Render request of the installed widget, or undefined until it is installed. */
	let requestRender: (() => void) | undefined;
	/** The context the widget is currently installed on. */
	let widgetCtx: ExtensionContext | undefined;
	let widgetInstalled = false;
	let timer: unknown;
	/** Timed responses since the last appended timing entry. */
	let responsesSinceTimingPersist = 0;
	/** Child session home, resolved once per session (mirrors gentle-pi). */
	let agentHome: string | undefined;
	/**
	 * Session epoch, bumped by every session_start. Async work captures it before
	 * its first await and compares it before folding: a /new or /resume inside a
	 * disk-join retry window must not pour the previous session's child into the
	 * fresh state, nor persist it there.
	 */
	let epoch = 0;
	/** Live decode tails for running children; driven by the render cadence. */
	const tails = new LiveChildTails();

	const appendEntry = typeof pi.appendEntry === "function" ? pi.appendEntry.bind(pi) : undefined;

	/**
	 * The host disposes and replaces the stored component on every setWidget
	 * call, and then calls that one component's render() on every render pass.
	 * Installing once with a component that reads currentLine is therefore
	 * enough: a repaint only needs a render request, never a re-registration.
	 */
	function installWidget(): void {
		if (!ctx?.hasUI) return;
		if (widgetInstalled && widgetCtx === ctx) return;
		try {
			ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
				requestRender = () => tui.requestRender?.();
				return {
					render(width: number): string[] {
						return [truncateToWidth(theme.fg("muted", currentLine), width)];
					},
					invalidate(): void {},
				};
			}, { placement: "aboveEditor" });
			widgetInstalled = true;
			widgetCtx = ctx;
		} catch {
			// A meter must never take the session down.
		}
	}

	function paint(force = false): void {
		if (!ctx?.hasUI) return;
		const now = Date.now();
		const speed = rates(state, now);
		const line = renderLine({ totals: totals(state), subagents: state.subagents, live: speed.live, average: speed.average, childLive: tails.rate() });
		if (!force && line === currentLine) return;
		currentLine = line;
		requestRender?.();
	}

	function ensureTick(): void {
		if (timer !== undefined || !ctx?.hasUI) return;
		if (state.liveStartedAt === undefined && tails.size === 0) return;
		timer = scheduler.start(() => {
			const parentStreaming = state.liveStartedAt !== undefined;
			const childStreaming = tails.size > 0;
			if (!parentStreaming && !childStreaming) {
				scheduler.stop(timer);
				timer = undefined;
				return;
			}
			// Child tails read at render cadence: new timed messages repaint the
			// line once, never per character.
			if (childStreaming) {
				void tails.tick().then((changed) => {
					if (changed) paint();
				}).catch(() => {
					// A failed read leaves the previous rate in place.
				});
			}
			if (parentStreaming) paint();
		}, TICK_MS);
	}

	function stopTick(): void {
		if (timer === undefined) return;
		scheduler.stop(timer);
		timer = undefined;
	}

	pi.on("session_start", async (_event, next) => {
		ctx = next;
		// Install before the first paint: the widget renders currentLine, and a
		// new session arrives with a new context that needs its own install.
		installWidget();
		// A re-fired session_start (reload, resume in place) rebuilds the
		// totals from the entries instead of stacking them onto the old fold.
		resetState(state);
		responsesSinceTimingPersist = 0;
		// A stale cadence or tail from the previous session must not survive into
		// this one: it would keep reading the old session's children into the
		// fresh line. The epoch invalidates work already in flight (the settle
		// path and the timing backfill below), which then discards its result.
		stopTick();
		tails.clear();
		epoch += 1;
		const sessionEpoch = epoch;
		// A resumed or reloaded session must start from its full history, not
		// from the moment this process came up.
		let entries: readonly unknown[] | undefined;
		try {
			entries = ctx.sessionManager.getEntries();
		} catch {
			// Bootstrap is best-effort; live events still accrue.
		}
		if (entries !== undefined) {
			// Every fold is independent: one malformed stream must not hide the
			// totals the other persisted streams still carry.
			try {
				foldEntries(state, entries);
			} catch {
				// Parent totals stay as live events accrue.
			}
			// Restores the child snapshots persisted at settle time, so the
			// subagent totals survive resume and reload, plus the cumulative
			// avg timing so the session average also survives.
			try {
				foldChildEntries(state, entries);
			} catch {
				// Child totals stay as bus events accrue.
			}
			try {
				foldTimingEntries(state, entries);
			} catch {
				// Timing stays live-only.
			}
		}
		const home = resolveAgentHome();
		agentHome = home;
		// Snapshots restored from older sessions (or persisted untimed) get their
		// decode timing from disk, fire-and-forget: the line paints when it lands.
		void backfillChildTiming(
			state,
			(taskId) => readChildTimingRetried(home, taskId, { retries: 1 }),
			() => epoch === sessionEpoch,
		)
			.then((changed) => {
				if (changed) paint(true);
			})
			.catch(() => {
				// A failed read leaves the child untimed; nothing to report.
			});
		// Usage sources re-register per session (the shell's no-op-replace
		// pattern) and stay inert unless the session targets their provider.
		// Settings under the dantonio-pi-meter key add custom bearer sources
		// on top of the built-in registry.
		//
		// getSettings() answers the merged global+project settings and the host
		// exposes no global-only read; ctx.isProjectTrusted() cannot split the
		// layers either, because an ordinary repository is trusted by default.
		// A project row is therefore indistinguishable from a global one, so
		// customUsageProviders refuses any row reusing a built-in provider id:
		// that is the key-redirection a cloned repository could mount against a
		// shipped adapter. Rows for other provider names still register.
		try {
			registerUsageSources(pi.events);
			const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
			const custom = customUsageProviders(
				settings ? (settings as Record<string, unknown>)[WIDGET_KEY] : undefined,
			);
			registerCustomUsageSources(pi.events, custom);
		} catch {
			// A usage source must never take the session down.
		}
		paint(true);
	});

	pi.on("message_update", async (event: MessageUpdateEvent) => {
		if (event.message.role !== "assistant") return;
		const payload = event.assistantMessageEvent;
		if (payload.type !== "text_delta" && payload.type !== "thinking_delta" && payload.type !== "toolcall_delta") return;
		noteDelta(state, payload.delta.length, Date.now());
		ensureTick();
	});

	pi.on("message_end", async (event: MessageEndEvent) => {
		if (event.message.role === "assistant") {
			endParentResponse(state, event.message.usage, Date.now());
			// Timing entries are cumulative and last-wins on fold, so one entry per
			// cadence (plus the shutdown flush) restores the average without
			// growing the session file by a block per response.
			responsesSinceTimingPersist += 1;
			if (appendEntry && responsesSinceTimingPersist >= TIMING_PERSIST_CADENCE && persistTiming(state, appendEntry)) {
				responsesSinceTimingPersist = 0;
			}
			paint(true);
			return;
		}
		// Summary tool results carry their own usage in canonical totals.
		if (event.message.role === "toolResult" && event.message.usage) {
			addUsage(state.parent, event.message.usage);
			paint(true);
		}
	});

	// A fresh compaction's summary tokens land as a compaction entry in the
	// session file; fold them as they happen so the line stays reconciled.
	pi.on("session_compact", async (event: SessionCompactEvent) => {
		const entry = event.compactionEntry;
		if (entry.usage) {
			addUsage(state.parent, entry.usage);
			paint(true);
		}
	});

	// A tree-navigation summary is a branch_summary entry generated by its own
	// LLM call: its usage lands only in that entry, never in a message_end.
	// session_start's history fold already counts it on resume, so the live
	// event folds it the same way and the line reconciles immediately.
	pi.on("session_tree", async (event: SessionTreeEvent) => {
		const entry = event.summaryEntry;
		if (entry?.usage) {
			addUsage(state.parent, entry.usage);
			paint(true);
		}
	});

	pi.events?.on?.(CHILD_STATUS_EVENT, (value: unknown) => {
		const event = value as ChildStatusEvent | null;
		if (!event || typeof event.taskId !== "string" || event.taskId.length === 0) return;
		// A status-less notification carries no lifetime signal: leave the tail
		// state exactly as it is instead of starting or ending one.
		if (typeof event.status !== "string") return;
		// Cleanup runs above the agent-home guard: any spelling outside the
		// running set must stop the tail (and its tick), even if the home is not
		// resolved yet. The running set is an allowlist, so unknown terminal
		// spellings clean up by default instead of being silently ignored.
		if (!CHILD_RUNNING_STATUSES.has(event.status)) {
			// Settled children stop contributing a live rate; their decode timing
			// folds into avg through the metrics path below.
			if (tails.untrack(event.taskId)) paint(true);
			return;
		}
		if (agentHome === undefined) return;
		if (tails.track(event.taskId, () => readChildSessionPath(agentHome!, event.taskId!))) {
			paint(true);
			ensureTick();
		}
	});

	pi.events?.on?.(CHILD_METRICS_EVENT, async (value: unknown) => {
		const event = value as ChildMetricsEvent | null;
		// Validate before awaiting: an event with no usable task id cannot win a
		// disk-join race, so it must paint immediately instead of sleeping out
		// the settle retry budget.
		const taskId =
			event !== null && typeof event === "object" && typeof (event as ChildMetricsEvent).taskId === "string" && (event as ChildMetricsEvent).taskId.length > 0
				? (event as ChildMetricsEvent).taskId
				: undefined;
		// gentle-pi emits launchedAt on its performance.now() monotonic clock
		// (uptime ms, not epoch), so the settle edge must use the same clock;
		// mixing in Date.now() once produced ~1.795e12 ms wall windows.
		const settleAt = performance.now();
		// The epoch this settle belongs to. A /new or /resume can replace the
		// session while the disk join sleeps; its result must then be discarded
		// instead of folded (and persisted) into the fresh state.
		const settleEpoch = epoch;
		// Decode timing comes from the child's session JSONL on disk; the host
		// writes the task record right after this event, so the join retries a
		// bounded number of times before degrading to an untimed child.
		const timing = taskId !== undefined && agentHome !== undefined ? await readChildTimingRetried(agentHome, taskId, { retries: TIMING_SETTLE_RETRIES }) : undefined;
		// The session was replaced while the join ran: this task belongs to the
		// previous session, which its own session_start already reset.
		if (settleEpoch !== epoch) return;
		// The task settled: its live tail ends here even if the status
		// notification raced ahead of or behind this event.
		const wasLive = tails.untrack(event?.taskId ?? "");
		if (!noteChild(state, value, settleAt, event?.launchedAt, timing)) {
			if (wasLive) paint(true);
			return;
		}
		if (appendEntry && event) persistChild(state, event.taskId, appendEntry);
		paint(true);
	});

	// Verified against the installed gentle-pi 5.1.0 source: this topic carries
	// the LOCAL SESSION id, not a task id — lib/runtime-metrics-children.ts:9
	// ("Contains only the local session join") and both listeners, which compare
	// the payload to ctx.sessionManager.getSessionId()
	// (extensions/runtime-metrics.ts:56 with live.id set at :65, and
	// extensions/gentle-agents.ts:1002 via activeSessionId()). No task id is
	// emitted, so the string is still read as a best-effort task id and the
	// tombstone is written only for a child this handler actually dropped: a
	// session id matches no stored task, so nothing is appended for it.
	pi.events?.on?.(CHILD_METRICS_REVOKED, (taskId: unknown) => {
		tails.untrack(typeof taskId === "string" ? taskId : "");
		if (typeof taskId !== "string" || !dropChild(state, taskId)) return;
		try {
			appendEntry?.(CHILD_SNAPSHOT_TYPE, { taskId, revoked: true });
		} catch {
			// Persistence is best-effort; the live line stays correct.
		}
		paint(true);
	});

	pi.on("session_shutdown", async () => {
		stopTick();
		tails.clear();
		// Flush the cumulative timing: the cadence may not have reached its
		// next persist, and folding is last-wins so one entry suffices.
		if (appendEntry) persistTiming(state, appendEntry);
		// The installed component outlives this instance otherwise: drop it so a
		// reload never leaves a frozen line above the editor.
		try {
			ctx?.ui.setWidget(WIDGET_KEY, undefined);
		} catch {
			// Shutdown cleanup is best-effort.
		}
		widgetInstalled = false;
		widgetCtx = undefined;
		requestRender = undefined;
		ctx = undefined;
	});
}
