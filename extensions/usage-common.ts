/**
 * Shared contract for subscription usage sources, matching Gentle Shell's
 * usage-source event (gentle-pi:usage-source/v1). Every provider mapper in
 * this package translates one documented HTTP payload into ProviderUsageLike;
 * the shell validates the shape, resolves the provider's own API key from
 * Pi's auth store, and renders the panel. Mappers are pure and defensive:
 * they answer undefined instead of throwing, and never invent meters for
 * data the provider did not report. The shared bearer fetch carries the
 * transport guard rails: a redirect is a hard error (a 3xx must never replay
 * the API key to another host or down to plaintext http), the keyed response
 * is never cached, each attempt is capped at ten seconds, and a body above
 * 1 MiB is discarded unread so a hostile endpoint cannot buffer unbounded data.
 * The module also owns the compact token-count formatter the meter line and the
 * provider plan lines share, so one set of numbers renders one way.
 */

export const USAGE_SOURCE_EVENT = "gentle-pi:usage-source/v1";
export const USAGE_SOURCE_SCHEMA = "gentle-pi.usage-source/v1";

/** Bodies larger than this are hostile or broken, never a usage payload. */
const BODY_CAP_BYTES = 1024 * 1024;

/** One fixed budget per attempt: a hung endpoint must never stall the panel. */
const REQUEST_TIMEOUT_MS = 10_000;

export interface UsageWindowLike {
	label: string;
	usedPercent: number;
	windowSeconds: number;
	resetAt: number | null;
}

export interface UsageLimitLike {
	name: string;
	windows: UsageWindowLike[];
	limitReached: boolean;
}

export interface ProviderUsageLike {
	provider: string;
	plan: string | undefined;
	limits: UsageLimitLike[];
	fetchedAt: number;
}

export interface UsageSourceEvents {
	emit(event: string, payload: unknown): void;
}

export type UsageSourceFetch = (
	apiKey: string | undefined,
	fetchFn: typeof fetch,
	now: number,
) => Promise<ProviderUsageLike | undefined>;

/** A non-negative finite number, else null — malformed fields become 0 upstream. */
export function finiteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, value));
}

/** 999 -> "999", 1234 -> "1.2k", 12_300_000 -> "12.3M". */
export function compact(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return "0";
	if (value >= 1_000_000) return `${trimDecimal((value / 1_000_000).toFixed(1))}M`;
	if (value >= 1_000) return `${trimDecimal((value / 1_000).toFixed(1))}k`;
	return String(Math.floor(value));
}

/** A fixed one-decimal string without its trailing ".0": "12.0" -> "12". */
export function trimDecimal(text: string): string {
	return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/**
 * A provider-supplied label safe for the panel: strings only, control
 * characters (C0/C1) stripped, whitespace collapsed, length bounded.
 * Everything else answers undefined — never invent display text.
 */
export function safeLabel(value: unknown, max = 48): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value.replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim();
	if (cleaned.length === 0) return undefined;
	// Truncate by code points: a UTF-16 slice can split a surrogate pair and
	// emit a lone surrogate into display text.
	const points = Array.from(cleaned);
	if (points.length <= max) return cleaned;
	return points.slice(0, max - 1).join("") + "…";
}

/** ISO 8601 string (or epoch milliseconds) to epoch milliseconds, else null. */
export function isoToMs(value: unknown): number | null {
	if (typeof value === "string") {
		const ms = Date.parse(value);
		return Number.isFinite(ms) ? ms : null;
	}
	if (typeof value === "number" && Number.isFinite(value)) return value;
	return null;
}

/**
 * Whole seconds until an exclusive reset instant, floored at zero. A reset
 * already in the past is a zero-length window, never a negative one, and an
 * absent reset is no window at all. Every mapper derives its window length
 * here so one reset instant renders the same length across providers.
 */
export function windowSecondsUntil(resetAt: number | null, now: number): number {
	if (resetAt === null) return 0;
	return Math.max(0, Math.round((resetAt - now) / 1000));
}

/**
 * Node's shipping RequestInit typings omit the fetch-standard `cache` member
 * even though the runtime honors it (undici's Request exposes it); declare it
 * locally instead of asserting the whole init away.
 */
type HardenedRequestInit = RequestInit & { cache?: "no-store" };

/**
 * One Bearer-authenticated GET against a provider's usage endpoint, run
 * through the shell-supplied fetch. The init sets `redirect: "error"` so a
 * 3xx cannot carry the Authorization header to another host or down to
 * plaintext http, `cache: "no-store"` so the keyed response is never
 * persisted, and a fresh `AbortSignal.timeout(10_000)` per call. That signal
 * belongs to this init: a host wrapper that needs its own cancellation can
 * merge it when it delegates (the wrapper decides how, never this module).
 * The body is bounded twice — a declared content-length above 1 MiB answers
 * undefined before any read, and the stream is read incrementally, abandoned
 * once it crosses the cap, then parsed. A missing key, HTTP failure, network
 * error, redirect, oversized body or untranslatable payload all answer
 * undefined — never throw, and never log the key or the error body.
 */
export function bearerFetchSource(
	url: string,
	translate: (payload: unknown, now: number) => ProviderUsageLike | undefined,
): UsageSourceFetch {
	return async (apiKey, fetchFn, now) => {
		if (!apiKey) return undefined;
		try {
			const init: HardenedRequestInit = {
				redirect: "error",
				cache: "no-store",
				headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			};
			const response = await fetchFn(url, init);
			if (!response.ok) return undefined;
			const declared = declaredLength(response);
			if (declared !== undefined && declared > BODY_CAP_BYTES) return undefined;
			const body = await readCappedBody(response, BODY_CAP_BYTES);
			if (body === undefined) return undefined;
			return translate(JSON.parse(body) as unknown, now);
		} catch {
			return undefined;
		}
	};
}

/** A numeric content-length in bytes, else undefined (absent or not a number). */
function declaredLength(response: Response): number | undefined {
	const raw = response.headers?.get?.("content-length");
	if (typeof raw !== "string") return undefined;
	const bytes = Number(raw);
	return Number.isFinite(bytes) ? bytes : undefined;
}

/**
 * The body as text, refusing anything above `cap` bytes. Streams are read
 * incrementally and abandoned at the cap, so an oversized body is never
 * buffered in full; a response without a stream body falls back to the whole
 * buffer and applies the same cap before decoding.
 */
async function readCappedBody(response: Response, cap: number): Promise<string | undefined> {
	const stream = response.body;
	if (stream && typeof stream.getReader === "function") {
		const reader = stream.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > cap) {
					await reader.cancel().catch(() => undefined);
					return undefined;
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return new TextDecoder().decode(merged);
	}
	const buffer = await response.arrayBuffer();
	if (buffer.byteLength > cap) return undefined;
	return new TextDecoder().decode(buffer);
}
