# Eevee

[English](README.md) | **简体中文**

一个主动型智能体：把长耗时工作交给后台 Worker 执行，你可以随时观察和引导它们，Eevee 只在必要时打扰你。

你只需与一个 Router 对话，它负责将工作规划为包含 Markdown 正文与结构化 TODO 清单的 Ticket，并派发给在后台并发运行的专属 Worker 执行。你可以随时打开任意 Worker，查看完整对话与任务日志、发送引导或中止它。Eevee 基于 [Pi Durable](https://github.com/earendil-works/pi) 构建。

> **状态：** 早期开发阶段（v0.0.1）。本地 Engine、CLI 与 Web UI 已经完整可用，但 API 与数据格式仍可能变化。

## 特性

- **Router、Ticket 与 Worker**：只读的 Router 负责共创 Ticket 与统筹调度，专属 Worker 在后台与对应 Ticket 绑定并并发执行。
- **可观测、可介入**：起草或编辑 Ticket，实时查看、引导或中止任意 Worker 与后台任务。
- **长期记忆**：静默运行的 Dreamer 将 Router 会话整理为可逐层展开的二叉森林。
- **项目**：每个项目可绑定多个工作目录，拥有独立的项目记忆与持久会话库。
- **模型与 MCP**：通过 Web UI 管理命名模型 Profile（`Balanced`、`Precise`、`Fast`）、模型提供方、模型、MCP 服务器与技能。
- **本地 Engine**：由单一后台进程在 `127.0.0.1` 提供同源 Web UI，无需登录。

## 快速开始

需要 Node.js 26 或更高版本。

```bash
git clone https://github.com/ming-kang/Eevee.git
cd Eevee
npm install --ignore-scripts
npm run build
cd apps/cli && npm link     # 将 `ev` 命令加入 PATH
```

然后启动 Engine 并打开 Web UI：

```bash
ev                      # 启动本地 Engine 并打开 Web UI（也可用 ev start）
ev status               # 显示本地 Engine 地址与 PID
ev stop                 # 优雅停止 Engine
```

开发与调试时使用 `ev start --foreground`，在前台运行 Engine。Engine 数据默认位于 `~/.eevee`，可通过 `EEVEE_HOME` 覆盖。项目与设置在 Web UI 中管理。

更新源码安装时，先拉取所需的 Git 更新，再运行 `ev update` 刷新依赖并重新构建。

## 开发

```bash
npm run check          # 依赖检查、架构边界检查、typecheck、lint 与测试
npm run build          # TypeScript Project References 与 Web UI 全量构建
npm run dev -- status    # 直接从源码运行 CLI
npm run dev:web        # 启动 Web UI Vite 开发服务器（代理至本机 Engine）
```

## 文档

- [设计文档](DESIGN.md)：愿景、原则与核心概念
- [架构文档](docs/architecture.md)：包划分、依赖边界、角色扩展装配与构建方式

## License

[MIT](LICENSE)
