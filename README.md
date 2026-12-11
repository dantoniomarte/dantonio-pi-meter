# dantonio-pi-meter

One subtle line above the Pi editor. Version history and per-version behavior changes: [CHANGELOG.md](CHANGELOG.md).

```text
in 93.6k · out 3.1k · cacheR 80k · cacheW 1.2k · 42 tok/s · avg 31 · +2 sa · sa 51 tok/s
```

- `in` is the full prompt volume: uncached input plus `cacheR` plus `cacheW`. This is the same number `/session-info` prints as **Input** for the orchestrator session file, so the line reconciles with that panel by construction.
- `cacheR` / `cacheW` are the cached split of `in`: tokens served from cache and tokens written to cache.
- `out` is provider-reported output. `in` `out` `cacheR` `cacheW` cover the orchestrator plus every settled subagent.
- `tok/s` is the live decode rate of the current orchestrator response. It is a character-stream estimate (about 4 characters per token), shown only while text is arriving.
- `avg` is the session average over every timed agent: the orchestrator plus each settled subagent, as total timed output tokens divided by total measured generation time. The orchestrator's cumulative timing is appended to the session file as one entry per ten timed responses, with a final entry flushed on shutdown; each subagent's decode timing is read from its own session file on disk (per-message `durationMs`, joined through the gentle-agents task record's `sessionPath`) and rides the same persisted child snapshot, so the average also survives resume and reload. A subagent whose timing cannot be read contributes tokens but not time — the average stays over the timed subset and never guesses.
- `sa <rate> tok/s` is the live decode rate of the subagents running right now, tailing their session files incrementally. It updates at message-completion cadence (when a child finishes a response, not per character) and aggregates several running children as total windowed output over total windowed duration. It disappears when no child is measurable — never a placeholder.
- `+N sa` counts settled subagents folded into the totals. It is a count only; the live `sa <rate> tok/s` segment covers subagent throughput.

## Reconciling with `/session-info`

`/session-info` reads the orchestrator session file only. The meter additionally folds every settled subagent, so its totals can legitimately exceed the panel's. To compare:

- `in` minus the subagents' prompt volume equals the panel's Input.
- `out` minus the subagents' output equals the panel's Output.
- The `+N sa` marker tells you how many subagents are inside the totals.

## Session lifecycle

- On `session_start` the meter folds the session's existing entries (assistant messages, summary tool results, compaction and branch summaries, standalone usage entries), so a resumed or reloaded session starts from its full history instead of from the moment the process came up.
- Fresh compactions fold their summary tokens as they happen (`session_compact`).
- Subagent snapshots are keyed by task id: a re-delivered snapshot replaces the stored one, and a snapshot marked revoked drops that task's tokens. Live revocation is best effort: it needs a host bus event that carries the task id, and the installed gentle-pi does not emit one — the event it publishes carries the local session id, which matches no task.
- Every settled subagent is also appended to the orchestrator session file as a custom entry (`dantonio-pi-meter:child-usage/v1`: task id, tokens, wall time, and the subagent's decode timing when readable). On resume or reload the meter restores those snapshots, so `out`, `in` and the `+N sa` marker keep counting subagents across sessions instead of dropping back to orchestrator-only numbers. A persisted tombstone (`revoked: true`) drops its task on restore too; it is written only for a task the live handler actually dropped, which today means none, since the host emits no task id.
- The cumulative `avg` timing rides the same mechanism as custom entries (`dantonio-pi-meter:avg-timing/v1` for the orchestrator, `timingMs`/`timedOutput` fields inside each `dantonio-pi-meter:child-usage/v1` snapshot for subagents); the last entry wins on fold, and snapshots without timing get a one-shot disk backfill on session start.
- Wall-time windows are kept only when plausible (finite, positive, at most one day). Snapshots persisted by versions that mixed `Date.now()` with the relay's `performance.now()` launch time stored windows of ~1.8e12 ms; those windows are dropped on restore while their tokens still count.

## What the meter does not count

Known blind spots, measured against subagent ground truth on 2026-11-22 (details in the session audit): a child's compaction and branch summaries (never emitted as assistant responses), turns beyond the relay's 128-response buffer, children killed by a session shutdown or settling while another session is active, and telemetry-env vetoes (`DO_NOT_TRACK`, `CI`, `GENTLE_AI_TELEMETRY=0` — these are enforced upstream by the gentle-pi relay, not by this package, whose only env reads are `GENTLE_PI_AGENT_HOME` and `PI_CODING_AGENT_DIR`). What is persisted is exactly what the relay reported at settle time.

## Render cost

The line is cached. It is rebuilt at most four times per second while the orchestrator streams, once when a response or subagent settles, and never on a clock. Pi diffs the screen by line, so an unchanged string writes nothing to the terminal. There is no sparkline, no mouse handler, and no per-token render.

## Limits

The parent's live `tok/s` stays orchestrator-only: subagents run in separate
processes and their streaming deltas never reach a parent-session extension.
The child live segment (`sa <rate> tok/s`) is child-only, built by tailing
session files, so it reads at message-completion cadence rather than per
character. The combined `avg` covers both, with one unit nuance: a child's
per-message `durationMs` includes request setup (timestamp to end), while the
parent's timing starts at the first streamed delta, so children weight the
average slightly conservatively. Two blind spots remain by source: subagent
token totals come from the relay's final-assistant snapshot, while the avg
timing comes from the child's session file, and legacy child messages without
`durationMs` stay untimed (tokens count, time does not). Subagent events also
carry task wall time (`launchedAt` to settle), kept as a persisted aggregate
for bookkeeping but never rendered as a rate: task time includes queueing,
thinking and tool execution, so it is not a decode rate. The relay may omit
`cacheWrite`; an absent field renders as 0, never as a guess. All disk reads
behind these metrics are best-effort reads of files Pi writes anyway; a
missing or malformed file degrades that metric to hidden, never to a wrong
number.

## Custom provider rows: what happens when one is dropped

A `usageProviders` row that fails validation is dropped with a console warning naming the provider and the reason - the panel no longer silently loses it. Since 0.6.0 URLs are https-only; since 0.6.1 `allowInsecure: true` is honored only for loopback and RFC 1918 private hosts (a LAN gateway), never for a public host. Since 0.7.0 private means matched by numeric range and exactly as written: loopback (127/8), RFC 1918, IPv6 loopback, unique-local and v4-mapped literals qualify, while link-local (169.254.0.0/16) and CGNAT (100.64.0.0/10) addresses are rejected, and the host is never resolved through DNS, so a name only counts when it literally spells a private address. Plaintext http to a public host would send the provider's API key in cleartext. Migrate a pre-0.6.0 plaintext row to `https://`, or to `allowInsecure: true` when it really is a LAN gateway. The provider name in that warning is display text, not terminal input: control characters are stripped before it reaches the console. Every custom row is then fetched under the same guard rails: a redirect is a hard error (a 3xx must never carry the API key to another host or down to plaintext http), the keyed response is never cached, each attempt is abandoned after ten seconds, and a body above 1 MiB is discarded unread so a hostile endpoint cannot buffer unbounded data. Each attempt also declares `Accept: application/json`, so an HTML error page is never parsed as a usage payload - every one of those outcomes simply leaves the row without a meter. Since 0.7.0 a row whose `provider` is a built-in id (`openrouter`, `torogoz`, `opencode`) is dropped with that same warning (`shadows a built-in provider`): Pi hands extensions the merged global and project settings, so a settings row can never be proven to come from the global layer, and reusing a built-in id would let a cloned repository point that provider's API key at its own URL - rows for other provider names still come from whichever layer the merge saw.

## Subscription usage panel (alt+u)

The meter also feeds Gentle Shell's usage panel (`alt+u` or `/gentle:usage`)
with subscription usage from the providers below. A source appears in the
panel only when the session targets that provider (the active provider or
one named by the active profile's subagent routing) and its API key is
configured in Pi; nothing is fetched otherwise.

| Provider | Usage data | Source |
| --- | --- | --- |
| Anthropic (Claude) | rate-limit windows | built into Gentle Shell |
| OpenAI Codex | rate-limit windows | built into Gentle Shell |
| torogoz | 7-day totals + per-model quotas | this package |
| OpenCode Go | rolling 5h / weekly / monthly windows | this package |
| OpenRouter | key credit limit + budget windows | this package |
| your router | whatever its API exposes | this package (custom, see below) |

Gemini (AI Studio / Vertex / Code Assist) and CommandCode's own plan expose
no public usage API, so no honest row exists for them; their BYOK traffic
shows up under the underlying provider (OpenRouter, etc.). OpenRouter's
deprecated `rate_limit` object is ignored on purpose.

### Custom providers

Any bearer-authenticated endpoint whose response matches one of the shipped
mapper styles can be added in settings, no code:

```json
"dantonio-pi-meter": {
  "usageProviders": [
    { "provider": "myrouter", "url": "https://api.myrouter.com/api/v1/key", "style": "openrouter" },
    { "provider": "gw", "url": "https://gw.example.org/v1/usage?days=7", "style": "usage_summary" }
  ]
}
```

- `provider` must be the session's provider id — that is how the shell
  resolves the API key and decides to show the row.
- `style` picks the response mapper: `openrouter` (the `GET /api/v1/key`
  shape, the de-facto router standard), `usage_summary` (torogoz-style
  quota rows), or `opencode-go` (rolling/weekly/monthly percent windows).
- Malformed entries are dropped; a broken custom provider never takes the
  session down.

## Install

```bash
pi install git:github.com/dantoniomarte/dantonio-pi-meter
```

Restart Pi or run `/reload`.

