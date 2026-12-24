<div align="center">
  <img src="./icons/rin.svg" width="72" height="72" alt="凛 Agent" />
  <h1>凛 Agent (Rin Agent)</h1>
  <p>可编排的 AI 智能体运行时，提供统一 CLI、TUI、WebUI、Autopilot 持续迭代与插件系统。</p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0--NC-blue.svg" alt="License" /></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg" alt="Node.js" />
    <img src="https://img.shields.io/badge/bun-%E2%89%A51.2-f9f1e1.svg" alt="Bun" />
    <a href="https://github.com/RingKoAI/rin-agent/stargazers"><img src="https://img.shields.io/github/stars/RingKoAI/rin-agent" alt="GitHub Stars" /></a>
  </p>
  <p><a href="./README.md">English</a> | 简体中文</p>
</div>

> **AI 智能体协同开发**：本项目在 AI Agent 辅助下完成架构演进与实现，所有核心路径均通过类型检查、代码规范检查与自动化测试验证，但仍可能存在意料之外的 Bug、安全漏洞或尚未完善的功能。如遇问题，欢迎提交 [Issue](https://github.com/RingKoAI/rin-agent/issues) 或 [Pull Request](https://github.com/RingKoAI/rin-agent/pulls)；如发现安全漏洞，建议直接通过邮件 [contact@ringkoai.com](mailto:contact@ringkoai.com) 联系。

## 核心特性

- **统一入口（`rin`）**：单可执行入口（`packages/app` → `dist/rin`），统一调度 `cli` / `tui`、`run`、`autopilot`、`swarm` 与 `web` 模式。
- **共享本地后端**：TUI 与 WebUI 共同连接本地 `127.0.0.1` HTTP/SSE/WebSocket 共享后端，采用显式客户端 attach/release 生命周期管理。
- **四种权限模式**：
  - `read-only`（只读）：仅查看文件与状态，禁止写入与命令执行。
  - `agent`（代理，**默认**）：单智能体工作区读写与命令执行。
  - `orchestrator`（编排）：完整多智能体 Swarm 调度能力。
  - `autopilot`（自动驾驶）：无人值守持续工作模式（`rin autopilot` / `/mode autopilot`），免人工审批并在同一会话中有界迭代，直至输出 `<promise>TASK_COMPLETE</promise>`。
- **工作流预设**：`request-review`（默认）、`auto`、`turbo`，精细控制文件编辑与命令执行审批策略。
- **插件系统（`@ringko-ai/plugins`）**：
  - 支持从 `~/.rin/plugins`、`<workspace>/.rin/plugins` 以及 `config.json`（本地 `path` 或 npm `package`）加载插件，兼容 `plugin.json` 与 `.rin-plugin/plugin.json`。
  - 支持 JS/TS `activate(ctx)` 入口（注册工具、斜杠命令、工作流、技能）以及声明式 `commands/*.md` 和 `skills/*/SKILL.md`。
- **多模型提供商与认证**：内置 HTTP/SSE/OAuth2 适配器（`openai-oauth`、`anthropic-oauth`、`gemini-oauth` 及兼容 API Key，凭证收口保存在 `~/.rin/auth.json`）。

## 快速开始

```powershell
pnpm install
pnpm run start
```

构建独立可执行文件（`dist/rin`）：

```powershell
pnpm run build
```

## 常用命令

```powershell
rin                                      # 启动交互式 TUI（默认）
rin web                                  # 启动或连接本地 WebUI 后端
rin run "<提示词>"                        # 非交互式执行单次任务
rin autopilot --max-iterations 10 "<提示词>"  # 无人值守持续迭代直到任务完成
rin swarm --mode orchestrator "<提示词>"  # 启动多智能体协同编排
```

全局配置与运行状态默认存放在 `~/.rin`（可通过环境变量 `RIN_HOME` 覆盖）。

## Monorepo 包结构

- `packages/app` — 统一 CLI 与打包入口（`dist/rin`）
- `packages/runtime` — 运行时编排器（`RinRuntime`）、`AgentHarness` 与共享后端服务
- `packages/configs` — 配置、权限模式、工作流、提供商与插件 schema 校验
- `packages/plugins` — 插件发现、npm/目录解析与声明式/JS 加载器
- `packages/tui` — 基于 Ink + React 的交互式终端界面
- `packages/frontend` — WebUI 前端
- `packages/sdk` — 提供商客户端、SSE 流式解析、OAuth2 与 Agent 循环
- `packages/tool` — 工作区安全隔离工具、循环执行器与技能注册表
- `packages/command` — 斜杠命令解析与注册表
- `packages/workflow` — 多智能体 Swarm 角色、路由与消息板
- `packages/session` — 会话持久化与上下文压缩
- `packages/task` — 任务 DAG 调度与取消
- `packages/i18n` — 多语言支持（`en`、`zh-CN`、`zh-TW`）
- `packages/log` — 结构化日志与密钥脱敏诊断记录

## 校验命令

```powershell
pnpm run typecheck
pnpm run lint
pnpm run test
```

## 许可证

本项目采用 [Apache-2.0 + No Capture License (Apache-2.0-NC)](./LICENSE)（Source-Available，基于 [MITNC-1.1](https://github.com/the-shop/mitnc) 并结合 Apache-2.0 专利授权与诉讼终止条款改造）。普通用户与开发者可自由使用、修改与分发；对存在非对称研究限制或 VIP 能力封锁的大模型厂商及其关联实体保留全部权利。
