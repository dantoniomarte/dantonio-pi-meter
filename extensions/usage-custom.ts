/**
 * User-defined custom usage providers. Users declare extra usage sources in
 * settings under the `dantonio-pi-meter` key, reusing one of the mappers
 * this package ships:
 *
 * ```json
 * "dantonio-pi-meter": {
 *   "usageProviders": [
 *     { "provider": "myrouter", "url": "https://api.myrouter.com/api/v1/key",
 *       "style": "openrouter" },
 *     { "provider": "gw", "url": "https://gw.example.org/v1/usage?days=7",
 *       "style": "usage_summary" }
 *   ]
 * }
 * ```
 *
 * `provider` must match the session's provider id (that is how the shell
 * resolves the API key and decides to list the row). Every entry is
 * validated defensively: malformed entries are dropped, never fatal.
 */

import {
	USAGE_SOURCE_EVENT,
	USAGE_SOURCE_SCHEMA,
	type UsageSourceEvents,
	bearerFetchSource,
	safeLabel,
} from "./usage-common.ts";
import { translateOpencodeUsage } from "./usage-opencode.ts";
import { translateOpenrouterUsage } from "./usage-openrouter.ts";
import { translateTorogozUsage } from "./usage-torogoz.ts";

export type CustomUsageStyle = "openrouter" | "usage_summary" | "opencode-go";

export interface CustomUsageProviderConfig {
	provider: string;
	url: string;
	style: CustomUsageStyle;
	/** Explicit per-entry opt-in for a plaintext LAN gateway over http. */
	allowInsecure?: boolean;
}

const STYLES: Record<CustomUsageStyle, (payload: unknown, now: number) => ReturnType<typeof translateTorogozUsage>> = {
	openrouter: translateOpenrouterUsage,
	usage_summary: translateTorogozUsage,
	"opencode-go": translateOpencodeUsage,
};

/**
 * https-only URL gate: a pasted config row must never send the provider's
 * API key over plaintext or to credentials embedded in the URL itself.
 * `allowInsecure` is the explicit opt-out for a LAN gateway.
 */
function isHttpUrl(value: unknown, allowInsecure = false): value is string {
	if (typeof value !== "string" || value.length > 2048) return false;
	try {
		const parsed = new URL(value);
		if (parsed.username !== "" || parsed.password !== "") return false;
		return allowInsecure ? parsed.protocol === "http:" || parsed.protocol === "https:" : parsed.protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * allowInsecure is a LAN-gateway escape hatch, not a public-plaintext permit:
 * plaintext http is honored only for loopback and RFC1918 hosts.
 */
function isPrivateHost(url: string): boolean {
	try {
		const hostname = new URL(url).hostname;
		if (hostname === "localhost" || hostname === "::1" || hostname.endsWith(".localhost")) return true;
		if (hostname.startsWith("127.")) return true;
		const match = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
		if (!match) return false;
		const first = Number(match[1]);
		const second = Number(match[2]);
		if (first === 10) return true;
		if (first === 172 && second >= 16 && second <= 31) return true;
		if (first === 192 && second === 168) return true;
		return false;
	} catch {
		return false;
	}
}

/**
 * One warn per dropped row: a silently emptied panel is a config error nobody
 * sees. The name comes from a settings file, so it only reaches the terminal
 * as display text — safeLabel strips control characters (an ESC in a provider
 * name must not become a console escape sequence).
 */
function warnDropped(provider: string, reason: string): void {
	const label = safeLabel(provider) ?? "(unnamed)";
	console.warn(`[dantonio-pi-meter] dropped usage provider "${label}": ${reason}`);
}

/** Validate one settings row; a string answer is the reason the row is dropped. */
function validateRow(row: Record<string, unknown>): string | undefined {
	if (typeof row.provider !== "string" || row.provider.length === 0 || row.provider.length > 64) return "invalid or missing provider name";
	const allowInsecure = row.allowInsecure === true;
	if (typeof row.url !== "string" || !isHttpUrl(row.url, allowInsecure)) {
		if (typeof row.url === "string" && /^http:\/\//i.test(row.url) && !allowInsecure) return "plaintext http:// url (set allowInsecure for a LAN gateway)";
		return "missing, malformed or oversized url (or embedded credentials)";
	}
	if (/^http:\/\//i.test(row.url) && !isPrivateHost(row.url)) return "allowInsecure covers only private/loopback hosts";
	if (typeof row.style !== "string" || !Object.hasOwn(STYLES, row.style)) return "unknown style";
	return undefined;
}

/** Parse and validate the settings blob; malformed entries are dropped with a diagnostic. */
export function customUsageProviders(raw: unknown): CustomUsageProviderConfig[] {
	if (!raw || typeof raw !== "object") return [];
	const providers = (raw as Record<string, unknown>).usageProviders;
	if (!Array.isArray(providers)) return [];
	const seen = new Set<string>();
	const parsed: CustomUsageProviderConfig[] = [];
	for (const entry of providers) {
		if (!entry || typeof entry !== "object") {
			warnDropped("(unnamed)", "entry is not an object");
			continue;
		}
		const row = entry as Record<string, unknown>;
		const reason = validateRow(row);
		if (reason !== undefined) {
			warnDropped(typeof row.provider === "string" && row.provider.length > 0 ? row.provider : "(unnamed)", reason);
			continue;
		}
		const provider = row.provider as string;
		if (seen.has(provider)) {
			warnDropped(provider, "duplicate provider name");
			continue;
		}
		seen.add(provider);
		parsed.push({ provider, url: row.url as string, style: row.style as CustomUsageStyle, allowInsecure: row.allowInsecure === true });
	}
	return parsed;
}

/** Register every valid custom entry as a bearer usage source. */
export function registerCustomUsageSources(events: UsageSourceEvents, config: CustomUsageProviderConfig[]): void {
	for (const entry of config) {
		const translate = STYLES[entry.style];
		events.emit(USAGE_SOURCE_EVENT, {
			schema: USAGE_SOURCE_SCHEMA,
			provider: entry.provider,
			pendingNote: `no ${entry.provider} usage yet · r to fetch`,
			fetch: bearerFetchSource(entry.url, translate),
		});
	}
}
