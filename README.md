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

## Install

```bash
pi install /home/dantonio/proyectos/pi-meter
```

Restart Pi or run `/reload`.
