# residual-gaps

Remediation of Gitea issue #20 (two residual gaps from the native review of the
0.7.0 range and its follow-up hardening), worked with the ODD workflow on branch
fix/residual-gaps.

## Specs

S1: Owner request (2026-12-11, verbatim): "ok, trabaja lo que dices que queda sin
corregir. Todo con nuestro workflow" — after the delivered audit round 2 and its
follow-ups, naming what was still unfixed.

S2: The authoritative remediation items are R1 and R2 in Gitea issue #20: (R1)
the stat-to-open window in the child session read must not reintroduce a blocking
read on a non-regular file; (R2) custom usage rows whose provider names differ
only by case are duplicates and the second is dropped with the existing
diagnostic.

S3: Delivery policy (owner's standing preference): work-unit commits on the
feature branch with Conventional Commits, tests and docs alongside behaviour;
push to both remotes (origin = Gitea, github = GitHub) and open PRs on both;
"hasta merge" authorizes merging the Gitea PR once checks and any due native
review are green; close the issue after merge; sync the installed clone.

S4: Contracts that must survive: README "a subagent whose timing cannot be read
contributes tokens but not time — the average stays over the timed subset and
never guesses"; a valid custom row keeps its configured provider spelling;
the only env reads are GENTLE_PI_AGENT_HOME and PI_CODING_AGENT_DIR.

## Tasks

T1 (S2/R1): non-regular child session file never blocks the read — open-based
kind check; FIFO test. Commit: pending

T2 (S2/R2): case-variant duplicate custom rows are duplicates — RED-first test,
folded duplicate set. Commit: pending

T3 (S3): delivery — CHANGELOG line per behaviour, full suite, assess, push both
remotes, PRs, merge, close #20, sync installed clone. Commit: pending

## Log

L1: "ok, trabaja lo que dices que queda sin corregir. Todo con nuestro workflow"
— issue #20 filed for the two residuals; this feature doc created; execution
starts on fix/residual-gaps from master 86068a5.
