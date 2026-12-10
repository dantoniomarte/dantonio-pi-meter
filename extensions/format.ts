/** Pure formatting for the one-line meter. No terminal, no timers. */

import { compact, trimDecimal } from "./usage-common.ts";

// The token-count formatter lives with the usage sources' shared helpers: the
// meter line and every provider plan line print the same magnitudes, so there
// is exactly one implementation. Re-exported here for the meter's consumers.
export { compact };

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** The four canonical usage counters, in the order the line renders them. */
export const USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

export function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function addUsage(into: Usage, from: Partial<Usage> | null | undefined): void {
	if (!from) return;
	for (const key of USAGE_FIELDS) {
		const value = from[key];
		if (typeof value === "number" && Number.isFinite(value) && value > 0) into[key] += value;
	}
}

export function sumUsage(a: Usage, b: Usage): Usage {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
	};
}

export function formatRate(tokensPerSecond: number | undefined): string {
	if (tokensPerSecond === undefined || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return "–";
	if (tokensPerSecond >= 100) return String(Math.round(tokensPerSecond));
	// A rate that rounds to zero is still a live rate: the dash is honest
	// ("unmeasurably slow"), a printed "0" would be a fake number.
	const shown = trimDecimal(tokensPerSecond.toFixed(1));
	return shown === "0" ? "–" : shown;
}

export interface MeterView {
	totals: Usage;
	/** Subagent tasks already folded into totals. */
	subagents: number;
	/** Live decode rate of the current parent response, if streaming. */
	live?: number;
	/** Session average: output tokens / measured generation seconds, all timed agents. */
	average?: number;
	/** Aggregate live decode rate of running children, when measurable. */
	childLive?: number;
}

/**
 * One line, dim, stable width for a given set of numbers.
 * Example: `in 93.6k · out 3.1k · cacheR 80k · cacheW 1.2k · 42 tok/s · avg 31 · +2 sa`
 *
 * `in` is the full prompt volume (uncached + cacheRead + cacheWrite), the same
 * number /session-info prints as Input; cacheR/cacheW are its cached split.
 * `+N sa` is a plain count of the settled subagent tasks already folded into
 * the totals; subagent throughput is not rendered on the line.
 */
export function renderLine(view: MeterView): string {
	const { totals } = view;
	const promptVolume = totals.input + totals.cacheRead + totals.cacheWrite;
	const parts = [
		`in ${compact(promptVolume)}`,
		`out ${compact(totals.output)}`,
		`cacheR ${compact(totals.cacheRead)}`,
		`cacheW ${compact(totals.cacheWrite)}`,
		`${formatRate(view.live)} tok/s`,
		`avg ${formatRate(view.average)}`,
	];
	if (view.subagents > 0) {
		parts.push(`+${view.subagents} sa`);
	}
	if (view.childLive !== undefined) parts.push(`sa ${formatRate(view.childLive)} tok/s`);
	return parts.join(" · ");
}
