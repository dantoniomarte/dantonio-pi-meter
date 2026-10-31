# pi-meter

One subtle line above the Pi editor.

```text
in 12.4k · out 3.1k · cacheR 80k · cacheW 1.2k · 42 tok/s · avg 31 · +2 sa
```

- `in` `out` `cacheR` `cacheW` are provider-reported totals for the whole session: the orchestrator plus every settled subagent.
- `tok/s` is the live decode rate of the current orchestrator response. It is a character-stream estimate (about 4 characters per token), shown only while text is arriving.
- `avg` is the session average: reported orchestrator output tokens divided by measured orchestrator generation time.
- `+N sa` counts settled subagents folded into the totals.

## Render cost

The line is cached. It is rebuilt at most four times per second while the orchestrator streams, once when a response or subagent settles, and never on a clock. Pi diffs the screen by line, so an unchanged string writes nothing to the terminal. There is no sparkline, no mouse handler, and no per-token render.

## Limits

Subagent events report tokens but not generation duration, so subagent time cannot move `avg`. Their tokens are included in the totals when the task settles.

## Usage panel (alt+u / `/gentle:usage`)

The extension also registers torogoz as a shell usage source, backed by
`GET https://api.torogozrouter.com/v1/usage`. The panel shows one provider line
with the account and 7-day totals on the plan text, plus a real metered window
(`used/limit`, reset at period end) for every model whose allowance is
`limited`. Unlimited models never draw a fake percentage — an unlimited plan
shows its consumption as text, exactly because the panel can only meter
percentages.

The panel lists torogoz when the session targets it: the active provider or
any provider named by the active profile's subagent routing. Press `r` inside
the panel to refresh; refreshes also run at session start and at most every
five minutes after a turn.

## Install

```bash
pi install /home/dantonio/proyectos/pi-meter
```

Restart Pi or run `/reload`.
