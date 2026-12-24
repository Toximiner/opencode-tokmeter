# TokMeter — `opencode-tokmeter`

Live **tokens per second** indicator for OpenCode Desktop and Terminal.

Desktop (GUI):

- A pill in the session header, before the usage numbers: `⚡ 42 tok/s` while a model is generating.
- A side panel (click the pill, or `/tokmeter`) with TTFT, the current step,
  a per-model split, a history sparkline and finished steps with exact rates.
- Settings in Settings › Plugins: hide the session-header pill, mix the steps of
  subagent sessions into the step list (on by default), and reset the counters.

Terminal (TUI):

- The same `⚡ 42 tok/s` pill in the prompt footer status row.
- `/tokmeter` opens a session panel with TTFT, the live estimate, the
  session average, the per-model split and finished steps with timestamps.
- Toggle the pill or the subagent steps, and reset the counters, from the
  command palette (`TokMeter: Toggle footer speed pill`,
  `TokMeter: Toggle subagent steps`, `TokMeter: Reset TokMeter counters`).

No privileged capabilities: the plugin only reads server events.

## The per-model split

Mixed-model workflows (a fast model driving the session, a stronger one in a
subagent) need to show where the tokens actually went. `By model` answers that
per row: token-weighted rate, generated tokens with the reasoning part broken
out, input tokens with the cache reads behind them, the heaviest context that
model was handed, step count, and the share of generated output.

- **Subagents are included.** A subagent runs in its own child session; the
  plugin subscribes to `session.created`, maps children to their parent, and
  rolls their steps into the parent's rows (the `steps/sub` cell reads
  `22/7 st` — 22 steps, 7 of them in subagents).
- **The step list can show them too.** `Finished steps` includes subagent steps
  by default, each tagged with its agent (`[coder]`), and the session average
  then covers the whole family. Turn it off — `show-subagent-steps` in Desktop
  settings, `TokMeter: Toggle subagent steps in the TokMeter panel` in the TUI
  palette — to see only the steps this session ran itself. A subagent's rows
  are also visible on their own by opening that session in `/sessions`.
- **Totals cover the whole run, not the visible step list.** `Finished steps`
  is capped at the last 20 steps; the split accumulates every step it has seen.
- **It is live state, not history:** the totals reset when the host restarts,
  and sessions that existed before startup are only counted for their own steps.

## A panel that does not move

A metrics panel that jumps twice per step is hard to read while a session
runs, so the layout is a fixed skeleton: the headline number, six key/value
rows, three per-model slots, eight step slots and the history block are always
printed, with placeholders where there is no data yet. Numbers are padded to
constant widths inside a monospace column, so digits line up and a value
gaining a digit cannot reflow its row; every field is always present instead of
being added when it becomes interesting; and the sparkline is the bottom
section, so the one block that needs two data points arrives without moving
anything. Long model ids are clipped rather than wrapped — wrapping would add
height and bring the jitter back — so the untruncated id lives where it already
does: the TUI panel, `/sessions`, and the step list of a subagent's own session.
Step numbers come from a tracker-wide counter, not a position in the capped list,
so a step keeps its `#12` while the window slides underneath it.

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

## What the extra rows mean

- **Generated tokens** is text *plus* reasoning — the same quantity the rate is
  computed from, so the headline and the total cannot disagree.
- **Reasoning tokens** breaks out the thinking part of it. It is exact and only
  exists once a step ends: streamed text does not say which model part it came
  from, so this row shows `—` while a step is still running.
- **Context carried** is `input + cache read + cache write` of the last finished
  step — what it costs to keep this conversation, as opposed to what the model
  produced with it. It gets a `!` at 300k or more (`CONTEXT_WARN_TOKENS`), the
  point where starting a fresh session or handing the task to a subagent usually
  beats feeding another turn. `By model` flags the heaviest step that model saw.
- **Delegated** is the price of delegation: how many child sessions actually ran
  work, how many steps they took, what they generated and what they had to be
  *given* to get oriented. A subagent starts with an empty context, so that
  input is a pure overhead of moving the task. On a real measured fix it was
  `1 sess 7 st 1.7k gen 16k in` — which is why handing over a ten-line edit
  rarely pays off, while a self-contained multi-file task does.
- **Today (all)** is every step this host has finished today: steps, generated,
  input and cache reads. It is the one number the plugin keeps on disk, so a
  restart does not blank the day.
- **Busiest sessions · this run** ranks the sessions this host has seen, so a
  long day can be read without opening `/sessions`. The id is shown by its tail,
  the same tail the session list shows.

## What survives a restart, and what is scoped where

Everything in the panel is a live view of the current session, with two
exceptions: `Busiest sessions · this run` covers every session this host has
seen since it started, and `Today (all)` covers the whole day — across sessions
**and** projects, because the Desktop half subscribes to events from all
connected servers. Both are honest about it in their own legend line.

The day totals are persisted: Desktop stores them with the app (the
`daily-totals` store), the terminal in its plugin storage, and a tracker that
has already counted a day never lets an older copy on disk overwrite it. Only
the last `MAX_DAYS` (60) days are kept.

If the laptop sleeps across midnight, the day bucket can straddle two dates —
that is what the reset control is for: `Reset TokMeter counters` in Desktop
settings, or `TokMeter: Reset TokMeter counters` in the terminal palette. It
clears the step list, the per-model split, the busiest list, the day totals and
the step numbering; the toggles stay as they are.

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
npm run check    # syntax-check gui/init.js and gui/speed.js
npm test         # tracker units + a Desktop smoke test + the ESM parity check
npm run sync:tui # regenerate tui/speed.mjs after editing gui/speed.js
```

`gui/speed.js` is pure, host-free logic shared by both halves;
`gui/init.js` is the CommonJS Desktop half (`plugin.defineWindow`) and
`tui/index.tsx` is the Solid/OpenTUI terminal half. Each only wires the
tracker to its host's event stream.

The TUI host cannot load CommonJS, so `tui/speed.mjs` is a generated ESM twin of
`gui/speed.js` — edit the Desktop file, then run `npm run sync:tui`;
`test/tui-speed.parity.test.js` fails if the two drift apart.

Anything passed to the Desktop `Store.Value()` must also be declared as a
`[[stores]]` entry in `gui/plugin.toml`, or the host keeps it in memory only.

## Release flow

The repo is the install source: `opencode plugin add github:Toximiner/opencode-tokmeter#main`
installs straight from `main`. Publishing to npm (`npm publish`, once the
`opencode-tokmeter` name is free) would additionally allow
`opencode plugin add opencode-tokmeter`.
