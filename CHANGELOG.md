# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.7.0] - 2026-12-09

Audit remediation (Gitea issues #11-#16): security hardening, meter correctness and lifecycle fixes from the second 2026-12-09 audit.

### Added
- Wiring tests for the persisted child snapshot, the revocation tombstone and the settings-to-usage-source bridge, plus behavioural assertions replacing the tautological ones in the meter and child-session suites.
- Repository gates: `.gitignore`, a CI workflow that runs the full suite, and a `prepublishOnly` check, so a release cannot ship without the typecheck and the tests.

### Changed
- Subscription usage fetches are hardened: a redirect is a hard error (a 3xx must never replay the API key to another host or down to plaintext http), the keyed response is never cached, each attempt is abandoned after ten seconds, a body above 1 MiB is discarded unread, and every attempt declares `Accept: application/json` so an HTML error page is never parsed as a usage payload.
- Dropped `usageProviders` diagnostics name the provider through `safeLabel`, so a settings file cannot inject control characters into the console.
- `allowInsecure` is honored only for anchored private literals: 127.0.0.0/8, RFC 1918, IPv6 loopback and unique-local. Link-local (169.254.0.0/16, where cloud metadata answers) and CGNAT (100.64.0.0/10) addresses are rejected, and a hostname is never resolved through DNS.
- A `usageProviders` row whose `provider` is a built-in id (`openrouter`, `torogoz`, `opencode`) is dropped with a diagnostic: the id is how the shell resolves that provider's API key, so a merged project settings row could redirect it to its own URL.
- That shadow guard compares provider ids case-insensitively, so a row spelled `OpenRouter` or `TOROGOZ` cannot shadow a built-in if the shell normalizes provider ids to one case. Only the guard is case-insensitive: a valid custom row keeps its configured spelling and registers under it (`MyRouter` stays `MyRouter`).
- CI pins `actions/checkout` and `actions/setup-node` to full commit SHAs (`# v4`) instead of the mutable major tag, so a retargeted tag cannot change what the release gate runs.
- A child tail skips a tick whose previous read is still in flight, and the guard is scoped per child: a read that never settles stalls only its own tail instead of every one, and a read that lands after its child was untracked, cleared or re-tracked is discarded instead of pushing a stale line or advancing the offset twice.
- A settled child whose tokens are unchanged but whose decode timing has just been resolved now reports a change, so the timing is persisted and repainted instead of living only in memory until resume.
- Branch summaries fold live through `session_tree`, like a compaction, instead of only on reload.
- Settle-time and backfill disk joins capture a per-session epoch and discard their result once a `session_start` moved it, so a child from the previous session is neither folded into nor persisted to the new one; a re-fired `session_start` also stops the tick and clears tracked tails.
- Child session reads are bounded: the session file is stat-gated (non-regular or oversized files are skipped), at most 8 MiB is read, a live tail attaches inside the last 64 KiB instead of re-reading a long child's whole history, and the restored-child backfill runs through a pool of four instead of an unbounded `Promise.all`.
- All three usage translators derive their window length from one shared helper.
- Code hygiene: the compact formatter moved out of the status-line module into the shared usage module, host events are typed with the package's exported event types, custom entries fold through one helper and one shared field tuple, and the write-only `subagentMs` aggregate is gone.

### Fixed
- Torogoz quota windows clamp into 0-100%, so an over-limit row saturates the meter instead of overshooting it.
- The torogoz plan line rounds a fractional `window_days` value instead of printing `7.4d`.
- OpenRouter plan totals saturate at 1e15 credits, so a broken payload renders a bounded amount instead of `$1e+308` or `$Infinity`.
- A custom provider row answers its configured provider id instead of the reused mapper's built-in one, and only renames a plan line the mapper itself prefixed with that built-in name.
- The unique-local gate requires a complete fc00::/7 first hextet, so `fda::1` and `fc1::1` (0x0fda, 0x0fc1) are public space and no longer let `allowInsecure` carry the API key to a plaintext public host.
- A response that streamed text and then ended without reported output no longer adds its generation time with zero tokens, so an aborted turn stops biasing the session average down.
- The child session file is opened non-blocking and judged by `fstat` on the open handle, so a path swapped for a FIFO between the check and the open can no longer block the meter.
- Custom usage rows whose provider names differ only by case are duplicates: the second is dropped with the existing diagnostic and the first keeps its configured spelling.

## [0.6.1] - 2026-12-09

Advisory follow-ups from the native review of the usage hardening (receipt of commit 3f65743).

### Added
- A diagnostic warning for every dropped `usageProviders` settings row, naming the provider and the reason (plaintext URL, embedded credentials, unknown style, duplicate name): a silently emptied panel is now a visible config error.

### Changed
- `allowInsecure` is honored only for loopback and RFC 1918 private hosts (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, localhost): it is a LAN-gateway escape hatch, not a public-plaintext permit. A public host with `allowInsecure: true` is dropped with its own diagnostic.

### Fixed
- `safeLabel` truncates by code points: a label whose boundary falls inside an astral character (emoji) keeps the character intact instead of emitting a lone UTF-16 surrogate.

## [0.6.0] - 2026-12-09

Audit remediation (Gitea issues #3-#10): every finding of the 2026-12-09 audit, verified with RED-first tests.

### Fixed
- `message_end` no longer stops the shared 250 ms tick, so the live `sa X tok/s` segment keeps updating while subagents run after the parent's turn ends (#3).
- Meter state resets on every `session_start`: re-fired starts no longer double-count parent tokens or leak `avg` across sessions, and a `/new` session starts from zero (#3).
- Short `FileHandle.read` results no longer corrupt the tail offset; the tail holds undecoded bytes until the line is complete (#4).
- Cumulative child decode timing uses its own 365-day plausibility bound instead of the one-day wall-time cap, so long-lived children keep their timing (#4).
- The settle handler validates the task id before any disk join: impossible ids return immediately instead of sleeping 10 × 150 ms on a file that can never exist (#6).
- Disk-join retries are stat-gated (size + mtime): an unchanged, timing-less session file stops the retry immediately (#6).
- `formatRate` renders the dash instead of a fake `0 tok/s`, and `compact` floors below the 1k boundary (999.6 stays "999") (#4).
- `totals()` returns a fresh object on every path (#4).

### Changed
- The `@R` subagent task-throughput marker is removed from the status line; the count marker stays as `+N sa` and the live `sa X tok/s` segment covers throughput (#10, owner decision).
- Timing persistence rides a 10-response cadence with an unconditional flush on `session_shutdown`; sessions stop growing one `avg-timing/v1` entry per response (#7).
- The widget is registered once per session; paint mutates the line and requests a render instead of re-registering ~4×/s (#7).
- Usage-provider URLs are https-only by default: plaintext `http://` rows and URLs with embedded credentials are rejected, with an explicit per-entry `allowInsecure` opt-in for LAN gateways (#5).
- The style whitelist uses `Object.hasOwn`, so prototype keys (`toString`, `constructor`, `__proto__`) are dropped (#5).
- Provider-controlled strings (`plan`, `user`, `model`, `label`, `scope`) are bounded and control-character-stripped via `safeLabel` before reaching the panel (#5).
- Peer dependencies pinned to the tested host range `^1.8.0`; `engines.node` raised to `>=22.13` (#8).

### Added
- Strict `tsc --noEmit` typecheck gate wired into `npm test` (#8).
- `test/meter-wiring.test.ts`: 12 wiring tests covering handler registration, the `message_end` tick lifecycle, per-fold failure independence, and session-state reset (#3, #8).

## [0.5.1] - 2026-11-24

### Fixed
- Removed a stray brace that closed `meterExtension` early (Gitea issue #2): the entry file failed to parse and every Pi process in the agent home exited 1 at startup. A syntax gate over all extension files now guards this class of defect.

## [0.5.0] - 2026-11-20

### Added
- Child decode metrics: per-message `durationMs`/`output` folded into the session average, and a live tokens/second segment for running subagents.
- Combined `avg` documentation: the session average covers the orchestrator plus every settled subagent.

## [0.4.2] - 2026-11-20

### Fixed
- `avg` survives resume; subagent task-throughput clock repaired (performance.now() origin).

## [0.4.1] - 2026-11-20

### Added
- Subagent snapshots persist across resume: settled child totals survive reload.

## [0.4.0] - 2026-11-05

### Added
- User-defined custom usage providers via settings (`usageProviders`), reusing the shipped mappers.

## [0.3.0] - 2026-11-05

### Added
- TorogozRouter, OpenCode Go and OpenRouter subscription usage sources.

## [0.2.0] - 2026-11-05

### Added
- Settled-subagent task throughput marker `+N sa @R` (removed in 0.6.0).

## [0.1.0] - 2026-11-05

### Added
- One subtle line above the editor: session token totals, live rate, session average.
