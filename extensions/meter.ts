/**
 * pi-meter — one subtle line above the editor.
 *
 * Shows session totals (orchestrator + settled subagents) for input, output,
 * cache read and cache write, plus a live tokens/second and a session average.
 *
 * Render cost: the line is a cached string. It is rebuilt at most 4 times per
 * second while the parent streams, once when a response or subagent settles,
 * and never on a clock. The TUI diffs by line, so an unchanged string writes
 * nothing to the terminal.
 */

import { truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { renderLine } from "./format.ts";
import { createState, endParentResponse, noteChild, noteDelta, rates, totals, type MeterState } from "./state.ts";
import { registerTorogozUsageSource } from "./usage-source.ts";

const WIDGET_KEY = "pi-meter";
const TICK_MS = 250;

interface AssistantEvent {
	message: { role?: string; usage?: Partial<MeterState["parent"]> };
	assistantMessageEvent?: { type?: string; delta?: string };
}

export default function meterExtension(pi: ExtensionAPI): void {
	const state = createState();
	const seenChildren = new Set<string>();
	let ctx: ExtensionContext | undefined;
	let cached = "";
	let timer: ReturnType<typeof setInterval> | undefined;

	function paint(force = false): void {
		if (!ctx?.hasUI) return;
		const now = Date.now();
		const speed = rates(state, now);
		const line = renderLine({ totals: totals(state), subagents: state.subagents, live: speed.live, average: speed.average });
		if (!force && line === cached) return;
		cached = line;
		try {
			ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
				render(width: number): string[] {
					return [truncateToWidth(theme.fg("muted", line), width)];
				},
				invalidate(): void {},
			}), { placement: "aboveEditor" });
		} catch {
			// A meter must never take the session down.
		}
	}

	function ensureTick(): void {
		if (timer || !ctx?.hasUI) return;
		timer = setInterval(() => {
			if (state.liveStartedAt === undefined) {
				clearInterval(timer);
				timer = undefined;
				return;
			}
			paint();
		}, TICK_MS);
	}

	function stopTick(): void {
		if (!timer) return;
		clearInterval(timer);
		timer = undefined;
	}

	pi.on("session_start", async (_event, next) => {
		ctx = next;
		// Bridge GET /v1/usage into /gentle:usage; re-registering per session is
		// the documented no-op-replace pattern.
		try {
			registerTorogozUsageSource(pi.events);
		} catch {
			// A usage source must never take the session down.
		}
		paint(true);
	});

	pi.on("message_update", async (event) => {
		const update = event as AssistantEvent;
		if (update.message?.role !== "assistant") return;
		const payload = update.assistantMessageEvent;
		if (payload?.type !== "text_delta" && payload?.type !== "thinking_delta" && payload?.type !== "toolcall_delta") return;
		noteDelta(state, payload.delta?.length ?? 0, Date.now());
		ensureTick();
	});

	pi.on("message_end", async (event) => {
		const update = event as AssistantEvent;
		if (update.message?.role !== "assistant") return;
		stopTick();
		endParentResponse(state, update.message.usage, Date.now());
		paint(true);
	});

	pi.events?.on?.("gentle:runtime-metrics:child/v1", (value: unknown) => {
		if (noteChild(state, value, seenChildren)) paint(true);
	});

	pi.on("session_shutdown", async () => {
		stopTick();
		ctx = undefined;
	});
}
