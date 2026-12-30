# Swarm & Sub-Swarm Architecture Notes

This document captures the design for multi-agent swarm collaboration and sub-swarm presets in Rin Agent.

## Key Principles

- **Single Host Process**: Swarm members run through a shared runtime and event log rather than separate standalone executables.
- **Name-Based Routing**: Agents address each other via `@name` routing over a shared message board and roster.
- **Model Selector Format**: Each swarm role specifies its model as `"<provider>/<model-name>"` only — do not duplicate a separate `provider` field.
- **Strict Model Resolution**: Unknown model or provider names must fail explicitly instead of silently falling back to another configured model.
- **No Built-In OS Sandbox**: Rin Agent intentionally delegates full workspace control to the runtime in `orchestrator` and `autopilot` modes. When running unattended autonomous workflows against untrusted or high-risk repositories, run `rin` inside the provided Docker image (`Dockerfile` / `docker-compose.yml`) instead of relying on an in-process sandbox.

## Built-In Sub-Swarm & Workflow Presets

Both `rin swarm --workflow-id <id>` and `dispatch_task(role, prompt)` (available in `orchestrator` and `autopilot` modes) resolve from the built-in presets in `packages/workflow/src/presets.ts`:

| Preset ID | Roles | Capabilities | Purpose |
| --- | --- | --- | --- |
| `explore` | `explorer` | `read` | Read-only codebase investigation, symbol mapping, and call-path analysis |
| `architect` | `architect` | `read` | Read-only module boundary, API contract, and execution planning |
| `frontend` | `frontend`, `reviewer` | `read`, `write`, `execute` | UI/component/styling implementation paired with adversarial review |
| `backend` | `backend`, `reviewer` | `read`, `write`, `execute` | Runtime, API, CLI, storage, and core logic paired with review |
| `tester` | `tester` | `read`, `write`, `execute` | Deterministic unit/integration test authoring and bug reproduction |
| `swarm` | `explorer`, `coder`, `reviewer` | mixed | General three-role explore/code/review collaboration |
| `orchestrator` | `explorer`, `architect`, `frontend`, `backend`, `tester`, `reviewer` | mixed | Full multi-specialist coordination across read-only and write-capable roles |
| `review` | `reviewer` | `read` | Read-only audit workflow |
| `agent` | `worker` | `read`, `write`, `execute` | Single-worker execution without sub-agent spawning |

Role aliases in `dispatch_task` normalize automatically (e.g. `explore` → `explorer`, `review` → `reviewer`, `test` → `tester`) and enforce capability boundaries per role (`explorer` and `architect` receive read-only tools only) plus `maxDepth` recursion limits.
