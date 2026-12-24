export type LocaleCode = "en" | "zh-CN" | "zh-TW";

export interface LocaleDescriptor {
  readonly code: LocaleCode;
  readonly name: string;
  readonly nativeName: string;
  readonly direction: "ltr" | "rtl";
}

export type MessageKey =
  | "app.usage.title"
  | "app.usage.cli"
  | "app.usage.web"
  | "app.usage.help"
  | "mode.readOnly"
  | "mode.agent"
  | "mode.orchestrator"
  | "mode.autopilot"
  | "workflow.requestReview"
  | "workflow.auto"
  | "workflow.turbo"
  | "auth.loggedOut"
  | "auth.noCredentials"
  | "auth.providersRemoved"
  | "providers.invalidName"
  | "providers.duplicateName"
  | "backend.started"
  | "backend.stopped"
  | "backend.attached"
  | "backend.conflict"
  | "command.unknown"
  | "error.invalidMode"
  | "error.invalidWorkflow"
  | "error.cancelled"
  | "error.timeout";

export type LocaleMessages = Readonly<Record<MessageKey, string>>;

export type TranslationVars = Readonly<Record<string, string | number | boolean>>;

export interface Translator {
  readonly locale: LocaleCode;
  readonly descriptor: LocaleDescriptor;
  t(key: MessageKey, vars?: TranslationVars): string;
}
