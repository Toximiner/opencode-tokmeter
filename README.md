# TokMeter — `opencode-tokmeter`

Live **tokens per second** indicator for OpenCode Desktop and Terminal.

Desktop (GUI):

- A pill in the session header, before the usage numbers: `⚡ 42 tok/s` while a model is generating.
- A side panel (click the pill, or `/tokmeter`) with TTFT, the current step,
  a per-model split, a history sparkline and finished steps with exact rates.
- A setting in Settings › Plugins to hide the session-header pill.

Terminal (TUI):

- The same `⚡ 42 tok/s` pill in the prompt footer status row.
- `/tokmeter` opens a session panel with TTFT, the live estimate, the
  session average, the per-model split and finished steps with timestamps.
- Toggle the pill from the command palette (`TokMeter: Toggle footer speed pill`).

No privileged capabilities: the plugin only reads server events.

## The per-model split

Mixed-model workflows (a fast model driving the session, a stronger one in a
subagent) need to show where the tokens actually went. `By model` answers that
per row: token-weighted rate, generated tokens, input tokens with the cache
reads behind them, step count, and the share of generated output.

- **Subagents are included.** A subagent runs in its own child session; the
  plugin subscribes to `session.created`, maps children to their parent, and
  rolls their steps into the parent's rows (`6 in subagents` / `(6 sub)`).
- **Totals cover the whole run, not the visible step list.** `Finished steps`
  is capped at the last 20 steps; the split accumulates every step it has seen.
- **It is live state, not history:** the totals reset when the host restarts,
  and sessions that existed before startup are only counted for their own steps.

## How the rate is computed

Server events do not carry token counts while streaming — `session.text.delta`
and `session.reasoning.delta` only carry text, and `session.step.ended`
carries the authoritative `tokens` at the end of a step. So:

- **Live** rate is estimated from streamed characters over a 2-second
  sliding window, using a chars-per-token factor (default 4) that is
  recalibrated after every finished step.
- **Finished** steps show the exact value: `(tokens.output +
  tokens.reasoning) / generation time`, measured from the first token.

The panel labels the live number as an estimate; history values are exact.

## Install

Standard way — add it to your global config with the CLI:

```sh
opencode plugin add github:Toximiner/opencode-tokmeter#main
```

or edit `~/.config/opencode/opencode.jsonc` directly:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:Toximiner/opencode-tokmeter#main"]
}
```

`#main` follows the branch: OpenCode checks for updates on startup and every
24 hours and reloads the plugin. Without `#main` (bare `github:Toximiner/opencode-tokmeter`)
the plugin stays on the version it first installed; `opencode plugin update
opencode-tokmeter` then installs the newest one manually.

Manage it like any package plugin:

```sh
opencode plugin check            # report updates
opencode plugin update opencode-tokmeter
opencode plugin remove opencode-tokmeter
```

Local development install (works offline, changes need a panel Reload in
Settings › Extensions › Plugins):

```jsonc
{ "plugins": ["/absolute/path/to/opencode-tokmeter"] }
```

On first run, approve the plugin in the dialog (it asks for no capabilities).

## Develop

```sh
npm run check   # syntax-check gui/init.js and gui/speed.js
npm test        # unit tests for gui/speed.js + a smoke test of gui/init.js
```

`gui/speed.js` is pure, host-free logic shared by both halves;
`gui/init.js` is the CommonJS Desktop half (`plugin.defineWindow`) and
`tui/index.tsx` is the Solid/OpenTUI terminal half. Each only wires the
tracker to its host's event stream.

## Release flow

The repo is the install source: `opencode plugin add github:Toximiner/opencode-tokmeter#main`
installs straight from `main`. Publishing to npm (`npm publish`, once the
`opencode-tokmeter` name is free) would additionally allow
`opencode plugin add opencode-tokmeter`.
