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
	type ProviderUsageLike,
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
 * The provider ids the built-in registry registers. A custom row may never
 * reuse one: the id is how the shell resolves the provider's API key, so a
 * row that shadows a built-in would redirect that key to its own url.
 * `usage-registry` is the source of truth; a test pins this list to it.
 */
export const BUILT_IN_USAGE_PROVIDERS: readonly string[] = ["opencode", "openrouter", "torogoz"];

/**
 * The same ids folded to lower case for the shadow guard only. A settings row
 * is matched case-insensitively (a shell that normalizes provider ids would
 * otherwise let `OpenRouter` shadow the built-in `openrouter` registration),
 * but the configured spelling is what a valid row keeps and registers under.
 */
const BUILT_IN_USAGE_PROVIDERS_FOLDED = new Set(BUILT_IN_USAGE_PROVIDERS.map((id) => id.toLowerCase()));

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
 * plaintext http is honored only for loopback, RFC 1918, and IPv6 unique-local
 * hosts.
 *
 * Hostnames are matched syntactically and never resolved through DNS: a name
 * that does not literally spell a private address stays public, because
 * whoever answers for that name decides where the API key would be sent.
 *
 * WHATWG URL keeps the brackets on an IPv6 hostname (`[::1]`) and serializes an
 * IPv4-mapped address as hex groups (`::ffff:a00:1`), so both shapes are read.
 */
function isPrivateHost(url: string): boolean {
	try {
		let hostname = new URL(url).hostname.toLowerCase();
		if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
		if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
		return hostname.includes(":") ? isPrivateIpv6(hostname) : isPrivateIpv4(hostname);
	} catch {
		return false;
	}
}

/** RFC 1918 and loopback dotted quad, read as the four octets the URL parser normalized. */
function isPrivateIpv4(hostname: string): boolean {
	const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (!match) return false;
	const first = Number(match[1]);
	const second = Number(match[2]);
	if (first === 10) return true;
	if (first === 127) return true;
	if (first === 172 && second >= 16 && second <= 31) return true;
	if (first === 192 && second === 168) return true;
	// Deliberately not private, so never a LAN gateway: link-local
	// 169.254.0.0/16 (where cloud metadata answers) and CGNAT 100.64.0.0/10 are
	// outside RFC 1918 and fall through with the rest of the public space.
	return false;
}

/** Bare IPv6 literal, brackets already stripped; only loopback and unique-local answer true. */
function isPrivateIpv6(literal: string): boolean {
	if (literal === "::1") return true;
	// fc00::/7 unique-local: the leading seven bits are 1111110, so the first
	// byte is 0xfc or 0xfd. The hextet must be complete and four digits long:
	// `fda::1` is 0x0fda and `fc1::1` is 0x0fc1, so their first byte is 0x0f and
	// they are ordinary public space. The URL parser strips leading zeros inside
	// a hextet (`0fda::1` serializes as `fda::1`), never the digits that make it
	// four characters, so requiring {2} trailing digits pins the whole hextet.
	// Link-local fe80::/10 stays public for this purpose.
	if (/^f[cd][0-9a-f]{2}:/.test(literal)) return true;
	// An IPv4-mapped address (::ffff:a.b.c.d) carries a v4 host, so it inherits
	// the v4 verdict; the URL parser serializes it as two trailing hex groups.
	const mapped = literal.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (mapped) {
		const high = Number.parseInt(mapped[1], 16);
		const low = Number.parseInt(mapped[2], 16);
		return isPrivateIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
	}
	return false;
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
		// A settings row can never be proven to come from the global layer (the
		// host hands extensions the merged global+project settings), and the id is
		// how the shell resolves the API key. A row reusing a built-in id would
		// therefore redirect that provider's key to its own url, so it is dropped.
		if (BUILT_IN_USAGE_PROVIDERS_FOLDED.has(provider.toLowerCase())) {
			warnDropped(provider, "shadows a built-in provider");
			continue;
		}
		// Duplicate detection folds case: the shell may resolve provider ids to a
		// single case, so `MyRouter` and `myrouter` name the same provider. The
		// first row wins and keeps exactly the spelling it was configured with;
		// only the registry key is folded.
		const folded = provider.toLowerCase();
		if (seen.has(folded)) {
			warnDropped(provider, "duplicate provider name");
			continue;
		}
		seen.add(folded);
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
			fetch: bearerFetchSource(entry.url, (payload, now) => answerAsProvider(translate(payload, now), entry.provider)),
		});
	}
}

/**
 * A reused mapper answers the built-in provider id it was written for, but the
 * shell keys the row, its API key and the panel label on the configured name,
 * so a custom row answers that name instead.
 *
 * Only a leading built-in name the mapper itself prefixed to the plan
 * (`torogoz · 7d …`, `openrouter · $12.34 used`) is renamed. Plan text the
 * payload supplied (`basic · 7d …`, `Go Plan`) is shown exactly as reported:
 * a custom row never invents display text.
 */
function answerAsProvider(usage: ProviderUsageLike | undefined, provider: string): ProviderUsageLike | undefined {
	if (usage === undefined || usage.provider === provider) return usage;
	const prefix = `${usage.provider} · `;
	const plan = usage.plan !== undefined && usage.plan.startsWith(prefix)
		? `${provider}${usage.plan.slice(usage.provider.length)}`
		: usage.plan;
	return { ...usage, provider, plan };
}
