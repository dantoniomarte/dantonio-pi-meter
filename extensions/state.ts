/**
 * Session meter state.
 *
 * Token totals come from provider-reported usage (parent message_end, and
 * settled gentle-pi subagent events). Speed is measured only on the parent:
 * streamed output characters are a proxy for live tokens/second, and the
 * session average is total output tokens divided by measured generation time.
 * Subagent events report tokens but not duration, so they cannot move the
 * average's denominator.
 */

import { addUsage, emptyUsage, sumUsage, type Usage } from "./format.ts";

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"] as const;

export interface MeterState {
	parent: Usage;
	children: Usage;
	subagents: number;
	/** Output characters seen in the current parent response. */
	liveChars: number;
	/** When the current parent response started emitting, ms. */
	liveStartedAt?: number;
	/** Accumulated parent generation time, ms. Excludes the live response. */
	generationMs: number;
	/** Output tokens of responses whose generation time is in generationMs. */
	timedOutput: number;
}

export function createState(): MeterState {
	return {
		parent: emptyUsage(),
		children: emptyUsage(),
		subagents: 0,
		liveChars: 0,
		generationMs: 0,
		timedOutput: 0,
	};
}

export function noteDelta(state: MeterState, chars: number, now: number): void {
	if (chars <= 0) return;
	state.liveStartedAt ??= now;
	state.liveChars += chars;
}

export function endParentResponse(state: MeterState, usage: Partial<Usage> | undefined, now: number): void {
	if (usage) addUsage(state.parent, usage);
	if (state.liveStartedAt !== undefined) {
		state.generationMs += Math.max(0, now - state.liveStartedAt);
		state.timedOutput += usage?.output && usage.output > 0 ? usage.output : 0;
	}
	state.liveChars = 0;
	state.liveStartedAt = undefined;
}

function reported(responses: unknown, field: string): number {
	if (!Array.isArray(responses)) return 0;
	let total = 0;
	for (const response of responses) {
		const tokens = (response as { tokens?: Record<string, { state?: unknown; value?: unknown }> } | null)?.tokens;
		const measurement = tokens?.[field];
		if (measurement?.state === "reported" && typeof measurement.value === "number" && Number.isFinite(measurement.value) && measurement.value > 0) {
			total += measurement.value;
		}
	}
	return total;
}

/** Fold one settled gentle-pi child metrics event. Returns false if ignored. */
export function noteChild(state: MeterState, event: unknown, seen: Set<string>): boolean {
	if (!event || typeof event !== "object") return false;
	const candidate = event as { taskId?: unknown; responses?: unknown };
	if (typeof candidate.taskId !== "string" || candidate.taskId.length === 0 || seen.has(candidate.taskId)) return false;
	const usage: Partial<Usage> = {};
	let any = false;
	for (const field of TOKEN_FIELDS) {
		if (field === "reasoning" || field === "totalTokens") continue;
		const value = reported(candidate.responses, field);
		if (value > 0) {
			usage[field] = value;
			any = true;
		}
	}
	if (!any) return false;
	seen.add(candidate.taskId);
	addUsage(state.children, usage);
	state.subagents += 1;
	return true;
}

export interface Rates {
	live?: number;
	average?: number;
}

/** Live rate from streamed chars; session average from reported output / time. */
export function rates(state: MeterState, now: number, charsPerToken = 4): Rates {
	const liveMs = state.liveStartedAt === undefined ? 0 : Math.max(0, now - state.liveStartedAt);
	const live = liveMs >= 250 && state.liveChars > 0 ? (state.liveChars / charsPerToken) / (liveMs / 1000) : undefined;
	const average = state.generationMs >= 250 && state.timedOutput > 0
		? state.timedOutput / (state.generationMs / 1000)
		: undefined;
	return { live, average };
}

export function totals(state: MeterState): Usage {
	return sumUsage(state.parent, state.children);
}
