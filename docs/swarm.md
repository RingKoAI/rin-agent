# Swarm Architecture Notes

This document captures the design for multi-agent swarm collaboration in Rin Agent.

## Key Principles

- **Single Host Process**: Swarm members run through a shared runtime and event log rather than separate standalone executables.
- **Name-Based Routing**: Agents address each other via `@name` routing over a shared message board and roster.
- **Model Selector Format**: Each swarm role specifies its model as `"<provider>/<model-name>"` only — do not duplicate a separate `provider` field.
- **Strict Model Resolution**: Unknown model or provider names must fail explicitly instead of silently falling back to another configured model.
- **Isolation**: Parallel write-capable workers should use isolated workspaces (such as `git worktree`) when editing the repository concurrently.
