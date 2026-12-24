# Rin Agent — Engineering & Architecture Guide

## Architecture

- **Single Executable Entry**: `@ringko-ai/app` (`packages/app`) is the sole build target and startup entry point. It compiles to the final binary (`dist/rin`) and dispatches both `cli` and `web` modes.
- **Workspace Layout** (`pnpm` monorepo + Bun runtime):
  - `packages/app` — Unified entry point (`cli` / `web` dispatch, builds `dist/rin`).
  - `packages/tui` — Interactive terminal frontend (TUI/REPL). Multiple TUI instances may attach concurrently to the shared backend.
  - `packages/web` — WebUI frontend (enabled only when `web` mode is started).
  - `packages/desktop` — Desktop frontend.
  - `packages/mobile` — Mobile frontend.
  - `packages/runtime` — Shared runtime lifecycle, orchestrator, and event/message bus.
  - `packages/configs` — Configuration parsing, permission modes (`read-only` / `agent` / `orchestrator`), workflow presets (`Request Review` / `Auto` / `Turbo`), provider & auth config.
  - `packages/command` — Command definitions and dispatch helpers.
  - `packages/sdk` — Agent protocol primitives, provider adapters (`packages/sdk/providers/`), and OAuth/auth flows (`packages/sdk/auth/`).
  - `packages/session` — Session persistence and transcript state.
  - `packages/task` — Task lifecycle, DAG scheduling, and cancellation.
  - `packages/workflow` — Multi-agent / swarm workflow definitions.
  - `packages/tool` — Tool execution, permission boundaries, and MCP process supervisor (`<module>/index.ts` pure export barrels).
  - `packages/i18n` — Localization / internationalization strings.
  - `packages/log` — Structured logging and diagnostics.
  - `docs/` — Design documentation (see `docs/swarm.md` for swarm architecture notes).
  - `CHANGELOG/` — Release notes directory.
  - `icons/` — Brand assets.
- **Pure Export Barrels**: Every package's `index.ts` (and any top-level `app.ts` wrapper where split) must only re-export public symbols with zero implementation logic.

## Core Design Invariants

1. **Shared Backend, No Heartbeat Termination**
   - CLI and Web are frontends attaching to a single shared backend.
   - Never add periodic frontend heartbeats that terminate the backend or abort running tasks on timeout.
   - Track attached clients via explicit attach/release lifecycle with generous request timeouts for slow MCP initialization.
2. **CLI vs Web Isolation**
   - Launching CLI mode does **not** expose the WebUI by default; WebUI pages are enabled only when `web` mode is explicitly started.
   - Before starting a Web service, list any already-running registered backends and prompt the user in interactive terminals to attach, stop-and-restart, or cancel. Never silently kill another workspace's backend or hang on non-interactive stdin.
3. **Async MCP Process Management**
   - Never use synchronous process-tree killing (`spawnSync`) on async runtime paths or request handlers; use async non-blocking tree kill with timeouts.
   - Always pass `windowsHide: true` (and `CREATE_NO_WINDOW` in native Windows helpers) to avoid spawning visible console windows.
   - Keep `Medium Mandatory Level` ACL on build directories on Windows so child processes and native guards are not launched at Low Integrity.
4. **Providers, Auth & Swarm Model Routing**
   - Provider `name` is strictly validated (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`), reserved names rejected, and uniqueness enforced case-insensitively.
   - Workflow / swarm role definitions specify models as `"<provider>/<model-name>"` only — do not duplicate a separate `provider` field.
   - Credential readiness must reflect actual stored credentials (never hardcode `configured: true` for OAuth). Removing the last OAuth account for a domain must remove orphaned OAuth provider entries, clear dangling default model references, and broadcast a config refresh.

## Commands

```powershell
pnpm install          # Install workspace dependencies
pnpm run start        # Run @ringko-ai/app entry (Bun)
pnpm run build        # Compile @ringko-ai/app into dist/rin
pnpm run typecheck    # Run typecheck across workspace packages
pnpm run lint         # Run linter across workspace packages
pnpm run test         # Run tests across workspace packages
```

## Verification Standards

- Target zero warnings and zero errors on affected `typecheck`, `lint`, and `test` checks.
- Do not delete, stub out, or silence code just to pass checks.
- Report unavailable or pre-existing failing checks honestly.
- Keep documentation minimal and accurate; put release entries in `CHANGELOG/` and update `README.md` / `README_zh.md` together.
