# Usage adapters — auto-detected subscription usage for alt+u

Feature: dantonio-pi-meter v0.4.0. Registry of usage-source adapters so the
Gentle Shell usage panel shows subscription windows for every provider that
exposes a documented usage API.

## Specs

S1: "que detecte automáticamente las suscripciones de lo que sea, claude, openai, gemini, opencode, commandcode y en nuestro caso torogozrouter. Que quede de cierto modo estandarizado y compatible con la mayoría de suscripciones"

S2: "adaptar para el público en general para que conecten sus propios proveedores y así nosotros torogozrouter"

S3 (research facts, binding limits): Claude/[OI]/nan are built into Gentle Shell. OpenCode Go exposes GET https://opencode.ai/zen/go/v1/usage (Bearer, rolling/weekly/monthly with percent + resetsAt, aliases usagePercent/resetsInSeconds/resetAfterSeconds; confirmed from vkhurana/opencode-ha-bridge-docker tests). OpenRouter exposes GET https://openrouter.ai/api/v1/key (Bearer; usage, limit, limit_remaining, rate_limit). Gemini and CommandCode own-plan have NO public usage API: documented as unsupported, no fake meters. CommandCode BYOK usage lives at its underlying provider.

## Tasks

T1 [S1,S2] Usage-source registry + opencode adapter, ported torogoz mapper — commit e9f48ec (includes T2)
T2 [S1,S2] OpenRouter generic router adapter + tests — commit e9f48ec (rate_limit skipped: deprecated upstream)
T3 [S2,S3] User-defined custom usage providers (settings key dantonio-pi-meter.usageProviders, styles openrouter/usage_summary/opencode-go) — commit c321968
T4 [S2] README compatibility matrix + version bump 0.4.0 — commit 190e385
T5 Full suite green (35/35); node --check on meter.ts pass; differential: session_start additions are try/catch-bounded, state logic unchanged and suite-covered

## Log

L1: "y no se podría adaptar para el público en general para que conecten sus propios proveedores y así nosotros torogozrouter?" + "Mira, me explicaré mejor. Lo que quiero es que detecte automáticamente las suscripciones de lo que sea, claude, openai, gemini, opencode, commandcode y en nuestro caso torogozrouter. Que quede de cierto modo estandarizado y compatible con la mayoría de suscripciones"

L2: User delegated research: "Investigalo vos" (CommandCode), "Vos elegí el mejor" (Gemini), "Investigá y decidí" (OpenCode). Decision recorded: v1 ships opencode + openrouter + torogoz; Gemini/CommandCode documented unsupported (no public API).
