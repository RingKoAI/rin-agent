import type { LocaleDescriptor, LocaleMessages } from "../types.ts";

export const ZH_TW_LOCALE: LocaleDescriptor = {
  code: "zh-TW",
  name: "Chinese (Traditional)",
  nativeName: "繁體中文",
  direction: "ltr",
};

export const ZH_TW_MESSAGES: LocaleMessages = {
  "app.usage.title": "凛 Agent — 統一 CLI 與 Web 助手",
  "app.usage.cli": "cli    啟動互動式終端機模式（預設）",
  "app.usage.web": "web    啟動本機 WebUI 後端服務",
  "app.usage.help": "help   顯示此用法說明",
  "mode.readOnly": "唯讀",
  "mode.agent": "代理",
  "mode.orchestrator": "編排",
  "mode.autopilot": "自動駕駛",
  "workflow.requestReview": "請求審查",
  "workflow.auto": "自動",
  "workflow.turbo": "極速",
  "auth.loggedOut": "已登出 {{provider}}。",
  "auth.noCredentials": "找不到 {{provider}} 的已儲存憑證。",
  "auth.providersRemoved": "已移除 {{count}} 個孤立的供應商設定。",
  "providers.invalidName": "無效的供應商名稱「{{name}}」。",
  "providers.duplicateName": "供應商名稱「{{name}}」重複（不分大小寫）。",
  "backend.started": "後端已在 {{url}} 啟動（PID {{pid}}）。",
  "backend.stopped": "後端已停止（PID {{pid}}）。",
  "backend.attached": "已連線至 {{url}} 上的現有後端。",
  "backend.conflict": "工作區 {{workspace}} 已在 {{url}} 執行另一個後端。",
  "command.unknown": "未知指令「{{command}}」。",
  "error.invalidMode": "無效的權限模式「{{mode}}」。",
  "error.invalidWorkflow": "無效的工作流程預設「{{workflow}}」。",
  "error.cancelled": "操作已取消。",
  "error.timeout": "操作於 {{ms}} 毫秒後逾時。",
};
