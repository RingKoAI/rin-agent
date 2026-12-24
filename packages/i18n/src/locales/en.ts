import type { LocaleDescriptor, LocaleMessages } from "../types.ts";

export const EN_LOCALE: LocaleDescriptor = {
  code: "en",
  name: "English",
  nativeName: "English",
  direction: "ltr",
};

export const EN_MESSAGES: LocaleMessages = {
  "app.usage.title": "Rin Agent — Unified CLI & Web Assistant",
  "app.usage.cli": "cli    Start interactive terminal mode (default)",
  "app.usage.web": "web    Start the local WebUI backend service",
  "app.usage.help": "help   Show this usage information",
  "mode.readOnly": "Read-Only",
  "mode.agent": "Agent",
  "mode.orchestrator": "Orchestrator",
  "mode.autopilot": "Autopilot",
  "workflow.requestReview": "Request Review",
  "workflow.auto": "Auto",
  "workflow.turbo": "Turbo",
  "auth.loggedOut": "Signed out from {{provider}}.",
  "auth.noCredentials": "No stored credentials found for {{provider}}.",
  "auth.providersRemoved": "Removed {{count}} orphaned provider configuration(s).",
  "providers.invalidName": "Invalid provider name \"{{name}}\".",
  "providers.duplicateName": "Duplicate provider name \"{{name}}\" (case-insensitive).",
  "backend.started": "Backend started at {{url}} (pid {{pid}}).",
  "backend.stopped": "Backend stopped (pid {{pid}}).",
  "backend.attached": "Attached to existing backend at {{url}}.",
  "backend.conflict": "Another backend is already running for {{workspace}} at {{url}}.",
  "command.unknown": "Unknown command \"{{command}}\".",
  "error.invalidMode": "Invalid permission mode \"{{mode}}\".",
  "error.invalidWorkflow": "Invalid workflow preset \"{{workflow}}\".",
  "error.cancelled": "Operation cancelled.",
  "error.timeout": "Operation timed out after {{ms}} ms.",
};
