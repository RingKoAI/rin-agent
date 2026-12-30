<div align="center">
  <img src="./icons/rin.svg" width="72" height="72" alt="Rin Agent" />
  <h1>Rin Agent</h1>
  <p>An orchestratable AI agent harness with unified CLI, TUI, WebUI, Autopilot, and plugins.</p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0--NC-blue.svg" alt="License" /></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg" alt="Node.js" />
    <img src="https://img.shields.io/badge/bun-%E2%89%A51.2-f9f1e1.svg" alt="Bun" />
    <a href="https://github.com/RingKoAI/rin-agent/stargazers"><img src="https://img.shields.io/github/stars/RingKoAI/rin-agent" alt="GitHub Stars" /></a>
  </p>
  <p>English | <a href="./README_zh.md">简体中文</a></p>
</div>

> **Built with AI Agents**: This project was designed and iterated with the assistance of AI coding agents. All core paths are verified with typechecking, linting, and automated tests, though unexpected bugs, security vulnerabilities, or unimplemented features may still exist. If you run into any issues, please open an [Issue](https://github.com/RingKoAI/rin-agent/issues) or submit a [Pull Request](https://github.com/RingKoAI/rin-agent/pulls); for security vulnerabilities, please contact [contact@ringkoai.com](mailto:contact@ringkoai.com) directly.

## Features

- **Unified Entry (`rin`)**: Single executable entry (`packages/app` → `dist/rin`) dispatching interactive `cli` / `tui`, non-interactive `run`, continuous `autopilot`, multi-agent `swarm`, and `web` server modes.
- **Shared Loopback Backend**: TUI and WebUI connect to a single shared `127.0.0.1` HTTP/SSE/WebSocket backend with explicit client attach/release lifecycle.
- **Permission Modes**:
  - `read-only` — Inspect files and state only.
  - `agent` — Single-agent workspace read, write, and command execution (default).
  - `orchestrator` — Full multi-agent swarm orchestration and `dispatch_task` sub-agent delegation.
  - `autopilot` — Unattended continuous iteration mode (`rin autopilot` / `/mode autopilot`) with automatic tool approval, sub-swarm delegation, and bounded loop execution until `<promise>TASK_COMPLETE</promise>`.
- **Sub-Swarm Presets (`@ringko-ai/workflow`)**: Built-in specialist workflows and roles (`explore`, `architect`, `frontend`, `backend`, `tester`, `orchestrator`, `swarm`, `review`) inspectable via `rin workflows` or `GET /api/workflows`, with capability-scoped tool isolation per role.
- **Workflow Presets**: `request-review` (default), `auto`, and `turbo` for fine-grained approval control.
- **Extensible Plugin System (`@ringko-ai/plugins`)**:
  - Discovers plugins from `~/.rin/plugins`, `<workspace>/.rin/plugins`, `config.json` (`path` or npm `package`), supporting both `plugin.json` and `.rin-plugin/plugin.json`.
  - Supports JS/TS `activate(ctx)` entrypoints (registering tools, slash commands, workflows, skills) as well as declarative `commands/*.md` and `skills/*/SKILL.md`.
- **Multi-Provider & Auth**: Built-in HTTP/SSE/OAuth2 adapters (`openai-oauth`, `anthropic-oauth`, `gemini-oauth`, and OpenAI/Anthropic/Gemini-compatible API keys stored under `~/.rin/auth.json`).

## Quick Start

```powershell
pnpm install
pnpm run start
```

Build standalone binary (`dist/rin`):

```powershell
pnpm run build
```

## CLI Usage

```powershell
rin                                      # Launch interactive TUI
rin web                                  # Start / attach WebUI backend
rin run "<prompt>"                       # Run a single prompt non-interactively
rin autopilot --max-iterations 10 "<prompt>"  # Run continuously until complete
rin swarm --mode orchestrator --workflow-id orchestrator "<prompt>" # Run multi-agent swarm preset
rin workflows                            # List built-in & plugin swarm presets
```

Global state and configuration live under `~/.rin` (override via `RIN_HOME`).

## Isolation & Docker

Rin Agent does **not** ship a built-in OS sandbox. For unattended autonomous development (`autopilot` / `orchestrator`), run Rin Agent inside the official Docker container to isolate the host filesystem while mounting only the target workspace:

```powershell
docker compose build
docker compose run --rm rin autopilot "<prompt>"
```

## Workspace Packages

- `packages/app` — Unified CLI & binary entry (`dist/rin`)
- `packages/runtime` — Orchestrator (`RinRuntime`), `AgentHarness`, and shared backend server
- `packages/configs` — Configuration, permission modes, workflows, providers, and plugin schemas
- `packages/plugins` — Plugin discovery, npm/directory resolution, and declarative/JS loader
- `packages/tui` — Ink + React interactive terminal UI
- `packages/frontend` — WebUI frontend
- `packages/sdk` — Provider clients, SSE streaming, OAuth2, and agent loop
- `packages/tool` — Workspace-contained tools, loop runner, and skill registry
- `packages/command` — Slash command parser and registry
- `packages/workflow` — Multi-agent swarm roster, router, and message board
- `packages/session` — Session persistence and compaction
- `packages/task` — Task DAG scheduling and cancellation
- `packages/i18n` — Localization (`en`, `zh-CN`, `zh-TW`)
- `packages/log` — Structured logging and secret-redacted diagnostics

## Verification

```powershell
pnpm run typecheck
pnpm run lint
pnpm run test
```

## License

Licensed under the [Apache-2.0 + No Capture License (Apache-2.0-NC)](./LICENSE) — a source-available license adapted from [MITNC-1.1](https://github.com/the-shop/mitnc) with Apache-2.0 patent terms. Free to use, modify, and distribute for ordinary users and developers; excludes AI model providers engaging in asymmetric research restrictions or VIP capability gating.
