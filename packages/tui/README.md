# @ringko-ai/tui

Interactive terminal frontend for Rin Agent, built with Ink and React. It renders a
full-frame alternate-screen workspace (with mouse wheel support through the
patched Ink dependency in `patches/ink@7.1.1.patch`).

## Layout

- The full terminal is one root container; the chat view and the composer/input
  area are separate child containers.
- Native terminal text selection works by default (mouse capture is off). Use
  `/mouse on` to enable wheel scrolling over the transcript (hold Shift to select
  text while capture is on); `/mouse off` restores drag-to-select/copy. The
  preference persists in `tui-preferences.json`.
- The transcript wraps by terminal cell width (CJK/emoji aware), folds completed
  tool activity per user turn, and keeps a stable reading anchor while new output
  streams. PgUp/PgDn or the mouse wheel (when capture is on) over the transcript
  browses history; returning to the bottom follows new output again.
- Ctrl+O expands original tool calls, arguments and output. Failed, cancelled,
  unknown and unmatched tool calls stay expanded.
- Ctrl+T toggles model reasoning. Display preferences persist in
  `<rin-root>/tui-preferences.json`.
- Each completed model turn ends with a status line:
  `✻ Cooked for 59s · <model-id> · <mode> · done 13:23` (elapsed wall time, model id, permission mode and local time).
- Input box: a right-aligned cumulative token line above the border, the session
  title embedded in the top rule, the `❯` prompt line, bottom rule and context hints.
- Footer: workspace/session title, mode/model/workflow and reported context usage
  plus the latest output rate.

## Commands

- `/status`, `/config`, `/usage` open the Settings pane (Status, Config, Usage,
  Providers, Auth, Tools). The Config page edits reasoning/tool display, mouse
  capture, thinking effort, context compaction and cycles the permission mode and
  workflow preset; persisted changes are written to the active config file.
  Settings pages never call a model or create a session.
- `/model` (or Ctrl+L) opens the model picker: Enter switches the session model
  only; Ctrl+S saves the highlighted model as the default and opens **Default
  settings** with rows for Default model, Current model, Thinking effort and
  Context compaction (context-window history pruning, `compaction.enabled`).
- `/mouse [on|off]` toggles terminal mouse capture; off keeps native text
  selection working.
- `/model`, `/connect`, `/login`, `/logout`, `/auth`, `/mode`, `/workflow` control
  providers and policy; `/swarm <goal>` dispatches a swarm.
- `/resume` (or Ctrl+R) opens the session picker. Ctrl+R renames, Ctrl+F forks and
  Ctrl+D deletes a saved session; resuming restores the visible transcript and
  prompt history. `/new` starts a fresh session, `/clear` clears and starts fresh.
- `/todos` browses plan steps, `/tools` lists tools, `/workspace` prints the root.
- `/shortcuts` shows keyboard help and `/help` lists all commands.
- `/effort [level]` sets the thinking level offered by the active model. Levels come
  from the model's `reasoningEfforts` map in `config.json` (for example
  `{ "off": "off", "low": "low", "high": "high", "max": "xhigh" }`), and the mapped
  wire value is sent verbatim as `reasoning_effort`; models without a map offer
  `off/low/high/max` and send the level name unchanged.
- `!<command>` runs a local shell command in the workspace without calling the
  model. It is denied in `read-only` mode, bounded by a five-minute timeout and
  256 KiB output limit, and can be interrupted with Esc/Ctrl+C.

## Keyboard

| Key | Action |
| --- | --- |
| Ctrl+L | Select model |
| Ctrl+P / Alt+P | Next / previous model |
| Shift+Tab | Cycle permission mode |
| Ctrl+O | Toggle tool details |
| Ctrl+T | Toggle reasoning display |
| Ctrl+X | Copy last answer |
| Ctrl+R | Session picker |
| Ctrl+G | Show / hide task tree |
| PgUp / PgDn | Browse transcript history |
| Shift+Enter / Alt+Enter | Newline |
| Esc | Interrupt run or close picker |
| Ctrl+C | Clear draft or interrupt; twice exits |
| Ctrl+D | Exit when the draft is empty |

## Tests

```sh
pnpm --filter @ringko-ai/tui run typecheck
pnpm --filter @ringko-ai/tui run test
```
