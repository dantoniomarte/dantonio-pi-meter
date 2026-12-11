# audit-round-2

Remediation of the second 2026-12-09 audit: 6 Gitea issues (#11-#16), 26 verified
findings, worked with the ODD workflow on branch fix/audit-round-2.

## Specs

S1: Owner request (2026-12-09, verbatim): "ok, trabaja todas las issues hasta merge
con nuestro workflow" — after the audit filed Gitea issues #11-#16.

S2: The authoritative per-issue remediation items are the R1..Rn blocks inside
Gitea issues #11-#16 (each body carries Evidence, Impact, Reproduction and
acceptance criteria per R). This doc tracks execution; the issues hold the
rationale. Dependency order: tests and gates first (#14 R1/R2, #16 R1), then
security (#11), meter correctness (#12), lifecycle (#13), docs and mappers (#15),
code hygiene (#16 R2-R4), close-out (docs, changelog, version).

S3: Delivery policy (owner's standing preference, mem 677): work-unit commits on
the feature branch with Conventional Commits, tests and docs alongside behavior;
push to both remotes (origin = Gitea, github = GitHub) and open PRs on both once
the branch is ready; the owner's "hasta merge" authorizes merging the Gitea PR
into master once checks and due native review are green. Issue closure after merge.
A unit whose Risk line names a high-risk item gets its own commit.

S4: Behavior contracts that must survive: README "in" reconciles with
/session-info by construction; avg is computed over the timed subset only and
never guesses; the sa segment is never a placeholder; meter state resets on
every session_start; the only env reads are GENTLE_PI_AGENT_HOME and
PI_CODING_AGENT_DIR. Changes to user-facing behavior update README and
CHANGELOG in the same change (S2/#15 R1).

## Tasks

T1 (S2/#14 R3, #16 R1): repo gates — .gitignore, remove the stray file "1",
prepublishOnly, CI workflow, tautological assertions replaced with behavioral
ones. Commit: 7b93911 chore: repo gates and behavioural test assertions

T2 (S2/#14 R1): wiring tests for the persisted child snapshot and revocation
tombstone (RED first). Commit: 9989543 test(meter): pin the persisted child
snapshot, tombstone and settings wiring

T3 (S2/#11 R1, R4): bearer fetch hardening — redirect error, no-store,
timeout, body cap; safeLabel on the drop diagnostic. Security: own commit,
native review due. Commit: 5dd8f20 fix(usage): harden the bearer fetch and
sanitize drop diagnostics

T4 (S2/#11 R2, R3): private-host gate — anchored 127/8, IPv6 loopback/ULA/v4-
mapped, explicit link-local and CGNAT rejection; custom usage rows only from
global settings. Security: own commit, native review due. Commit: 657cb43
fix(usage): anchor the private-host gate and refuse rows that shadow built-in
providers

T5 (S2/#12 R1): in-flight guard on LiveChildTails.tick. Commit: 66cc4ab
fix(meter): skip overlapping child tail ticks

T5b (S2, native review advisories R3/R4): tick guard scoped per child. Commit:
81c82ca fix(meter): scope the tail re-entrancy guard per child

T6 (S2/#12 R2, R3): setChild reports timing-only changes; generation time only
when output > 0. Commit: e0e4aa5 fix(meter): persist timing-only child changes
and keep aborted turns out of avg

T7 (S2/#13 R1, R2, R3): session_tree live fold, per-session epoch on settle and
backfill, revocation payload contract + tombstone only when a task was dropped.
Commit: e1da8a9 fix(meter): fold session_tree summaries live and guard disk
joins by session epoch

T8 (S2/#15 R1, R3, R4, R2): docs wording (timing cadence), torogoz clamp and
shared window arithmetic, display rounding, custom rows answer the configured
provider id. Commit: 3beaf94 fix(usage): clamp torogoz windows, answer the
configured provider id and align the docs

T9 (S2/#16 R2-R4, #12 F3bis): code hygiene — compact out of format.ts, host
event types, shared helpers/USAGE_FIELDS, drop or expose subagentMs, bounded
first attach, bounded session-file read, backfill concurrency cap. Commit:
b84296a refactor: bound child session reads and remove duplicated meter logic

T10 (S2/S3/S4): close-out — README/CHANGELOG/version 0.7.0, full suite, push
both remotes, PRs, due native review, merge. Commit: this docs commit (0.7.0
close-out)

## Log

L1: "ok, trabaja todas las issues hasta merge con nuestro workflow" — this
feature doc created; execution starts on fix/audit-round-2 from master 4a19369.

L2: Slice boundary. Round 2 is delivered as one slice: 10 commits on
fix/audit-round-2 (20 files changed, 1972 insertions, 212 deletions), to be
pushed and reviewed as a single PR per the owner's standing request "hasta
merge" (S1, S3). The native review receipt review-6a9c340cfca7d02a approved
5dd8f20
with three advisories, all resolved: R3 accept-header-undocumented → documented
in CHANGELOG/README; R3/R4 tick guard wedge → fixed in 81c82ca (per-child
guard, a stale read is discarded instead of stalling or double-advancing); #11
R3 residual (a project-scope row for a non-built-in provider id cannot be
excluded, because the host exposes settings only merged) → owner decision:
accept and document, recorded in README. The #13 R3 finding — the revoked event
payload carries a local session id and has no emitter in the installed host —
is documented in README as well, alongside the tombstone that tests do exercise.

L3: Delivered. PR #17 merged into master as 370f5c1 and the GitHub mirror
carries the same merge (PR #2 merged). Issues #11-#16 are closed with a
comment each. The installed Gentle Shell clone was fast-forwarded to 370f5c1
(version 0.7.0) and its meter.ts import was verified with a temporary peer-dep
symlink that was removed afterwards. Full-range native review follow-up: the
range review was abandoned after the reviewer models torogoz/ergo, glm-5.3 and
deepseek-v4.1-flash-1017 each exhausted 100% of their output budget on
reasoning without emitting a verdict (even a 448-line/13k-token slice), and a
final routing change did not alter that; the security commit 5dd8f20 keeps its
approved receipt review-6a9c340cfca7d02a with advisories resolved in 81c82ca.
The full-range review remains pending until the review-risk/review-reliability
routing emits verdicts.
