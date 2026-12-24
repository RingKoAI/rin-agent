import type { LocaleDescriptor, LocaleMessages } from "../types.ts";

export const ZH_CN_LOCALE: LocaleDescriptor = {
  code: "zh-CN",
  name: "Chinese (Simplified)",
  nativeName: "简体中文",
  direction: "ltr",
};

export const ZH_CN_MESSAGES: LocaleMessages = {
  "app.usage.title": "凛 Agent — 统一 CLI 与 Web 助手",
  "app.usage.cli": "cli    启动交互式终端模式（默认）",
  "app.usage.web": "web    启动本地 WebUI 后端服务",
  "app.usage.help": "help   显示此用法说明",
  "mode.readOnly": "只读",
  "mode.agent": "代理",
  "mode.orchestrator": "编排",
  "mode.autopilot": "自动驾驶",
  "workflow.requestReview": "请求审核",
  "workflow.auto": "自动",
  "workflow.turbo": "极速",
  "auth.loggedOut": "已退出登录 {{provider}}。",
  "auth.noCredentials": "未找到 {{provider}} 的已保存凭证。",
  "auth.providersRemoved": "已移除 {{count}} 个孤立的提供商配置。",
  "providers.invalidName": "无效的提供商名称“{{name}}”。",
  "providers.duplicateName": "提供商名称“{{name}}”重复（不区分大小写）。",
  "backend.started": "后端已在 {{url}} 启动（PID {{pid}}）。",
  "backend.stopped": "后端已停止（PID {{pid}}）。",
  "backend.attached": "已连接到 {{url}} 上的现有后端。",
  "backend.conflict": "工作区 {{workspace}} 已在 {{url}} 运行另一个后端。",
  "command.unknown": "未知命令“{{command}}”。",
  "error.invalidMode": "无效的权限模式“{{mode}}”。",
  "error.invalidWorkflow": "无效的工作流预设“{{workflow}}”。",
  "error.cancelled": "操作已取消。",
  "error.timeout": "操作在 {{ms}} 毫秒后超时。",
};
