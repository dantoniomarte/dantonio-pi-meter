# audit-fixes

Remediation of the 2026-12-09 audit: 8 Gitea issues (#3-#10), 22 verified findings,
worked one by one with the ODD workflow on branch feat/audit-fixes.

## Specs

S1: Owner request (2026-12-09, verbatim): "Ok, trabaja todas las issues una a una
con nuestro workflow y lueg me explicas de forma simple" — followed by the quoted
evidence-limits list (relay `performance.now()` origin vs this process; `message_end`
on aborted streams; bus handler accumulation across `/reload`; `foldEntries` vs
`/session-info` parity). The final deliverable includes a plain-language explanation
of each of those four points.

S2: The authoritative per-issue remediation items are the R1..Rn blocks inside
Gitea issues #3-#10 (each issue body carries its own Evidence, Root cause, Impact,
and acceptance criteria per R). This doc tracks execution; the issues hold the
full rationale. Worked in dependency order: gates first (#8), then lifecycle (#3)
RED-first, corruption (#4), usage hardening (#5, security — native review due),
retry latency (#6), growth/perf (#7), @R removal (#10), docs/packaging (#9 + #8
R3/R4), final verification (T9).

S3: Delivery policy: work-unit commits on feat/audit-fixes only (Conventional
Commits, tests and docs alongside behavior, ~400 authored lines per slice). No
push, no PR, no merge without an explicit owner decision. Issue closure happens
only after the owner verifies.

S4: Behavior contracts that must survive: README:7 (line reconciles with
/session-info), README:13 (avg over every timed agent), README:16-17 (cadence,
never a placeholder). The @R removal (#10) is the owner's recorded decision and
changes the README examples in the same change.

## Tasks

T1 (S2/#8-R1): typecheck gate — devDependencies (typescript ^5, @types/node ^22,
peers pinned @1.8.0), strict tsconfig.json (noEmit, nodenext,
allowImportingTsExtensions), "typecheck" script wired into "test"; fix surfaced
type errors. Commit: (pending)

T2 (S2/#3): lifecycle fixes RED-first — deps-injected tick scheduler +
test/meter-wiring.test.ts (registrations, message_end keeps child tick alive,
per-fold restore, session_start reset, untrack-above-guard, non-running status
set); then R1 delete stopTick in message_end, R2 resetState() in state.ts called
at session_start top, R3 per-fold try/catch, R4 untrack above agentHome guard.
Commit: (pending)

T3 (S2/#4): silent-corruption fixes — bytesRead-correct tail read (contract fix;
real-FS multi-byte split test), parseTimedLine exported from child-live and
reused by child-sessions, sanitizeTiming separate bound for cumulative decode,
formatRate fake-zero guard + compact floor, totals() copies parent. RED where
observable, contract-fix rationale where not. Commit: (pending)

T4 (S2/#5): usage hardening — https-only isHttpUrl with userinfo rejection and
optional per-entry allowInsecure, Object.hasOwn style whitelist, safeLabel()
applied to plan/user/model/label/scope; negative tests. Security: native review
due on this commit. Commit: (pending)

T5 (S2/#6): retry latency — validate taskId before awaiting, retries param
(backfill passes 1), Promise.all backfill, stat-gated re-read so retries stop
re-reading unchanged files. Commit: (pending)

T6 (S2/#7): growth/perf — persistTiming cadence (every 10 timed responses +
always on session_shutdown), delete persistedTiming/GenerationTiming, widget
registered once per session with mutable current line (host setWidget semantics
verified against installed pi-tui before this change). Commit: (pending)

T7 (S2/#10): drop @R from +N sa — renderLine stops appending @R, MeterView
loses subagentRate, README @R sections removed/rewritten, tests updated.
Commit: (pending)

T8 (S2/#9 + #8-R3/R4): docs & packaging — engines >=22.13, peerDeps ^1.8.0 with
README tested-combination note, CHANGELOG.md (reconstructed from git log) +
files + README link, env-veto paragraph marked host-side, version anchors,
version bump 0.5.1 -> 0.6.0 (behavior change: @R removed). Commit: (pending)

T9 (S1, S4): final verification — full suite + typecheck + syntax gate green;
each issue's acceptance criteria re-graded; plain-language answers for the four
evidence-limit points (host source consulted where readable); report to owner.
Commit: (pending, if any fix-ups)

## Log

L1: "Ok, trabaja todas las issues una a una con nuestro workflow y lueg me
explicas de forma simple" + quoted evidence-limits list — this feature doc
created; execution started on feat/audit-fixes; explanation deferred to T9
close-out as the owner asked.

L2: Slice boundary (2026-12-09): 6 commits / ~880 authored lines since
origin/master (T1 6264ece, T2 f9a63d2, T3 625be78, T4 3f65743, test pin
d00844c). T4 carried native review (approved, review-6e3deb6b4b1ba2d6) and
independent verification (6/6). Advisory follow-ups recorded from the native
review: legacy http rows now drop silently (consider a surfaced diagnostic),
allowInsecure is not scoped to private hosts (document blast radius or scope
it), safeLabel truncates at UTF-16 code units (surrogate pairs can split -
consider code-point truncation).
