# Eevee

[English](README.md) | **简体中文**

一个主动型智能体：把长耗时工作交给后台 Worker 执行，你可以随时观察和引导它们，Eevee 只在必要时打扰你。

你只需与一个 Router 对话，它负责将工作规划为包含 Markdown 正文与结构化 TODO 清单的 Ticket，并发给在后台并发运行的专属 Worker 执行。Worker 会把进展、勾选的 TODO 和结果写回 Ticket。你可以随时打开任意 Ticket，查看运行记录与任务日志、发送引导或中止它。Eevee 基于 [Pi Durable](https://github.com/earendil-works/pi) 构建。

## 特性

- **Router、Ticket 与 Worker**：Router 可以自己调研和修改代码，负责共创 Ticket 与统筹调度；每个 Ticket 由一个专属 Worker 在后台并发执行，运行结束后进入 `review`，由 Router 或你关闭。
- **可观测、可介入**：起草或编辑 Ticket，实时查看、引导或中止任意 Ticket 的运行与后台任务。
- **今日**：每天一页大纲，随手记录想法和待办，与 Router 共享。
- **长期记忆**：静默运行的 Dreamer 将 Router 会话整理为可逐层展开的二叉森林。
- **项目**：每个项目可绑定多个工作目录，拥有独立的项目记忆与持久会话库。
- **模型与 MCP**：通过 Web UI 管理命名模型 Profile（`Quick`、`Balanced`、`Precise`）、供应商、模型、MCP 服务器与技能。
- **本地 Engine**：由单一后台进程在 `127.0.0.1` 提供同源 Web UI，无需登录。

## 快速开始

需要 Node.js 26 或更高版本。

```bash
npm install -g @astralyn/eevee --ignore-scripts
```

然后启动 Engine 并打开 Web UI：

```bash
ev                      # 启动本地 Engine 并打开 Web UI（也可用 ev start）
ev open                 # 在浏览器中打开 Web UI
ev status               # 显示本地 Engine 地址、PID 与版本（支持 --json）
ev logs -f              # 查看或实时跟踪 Engine 守护进程日志
ev restart              # 重启 Engine（默认不重新打开浏览器，可加 --open）
ev doctor               # 检查 Node、数据目录、崩溃记录与 Engine 就绪状态
ev update               # 从 npm 更新 @astralyn/eevee（可加 --check 仅检查）
ev stop                 # 优雅停止 Engine
```

开发与调试时使用 `ev start --foreground`，在前台运行 Engine。Engine 数据默认位于 `~/.eevee`，可通过 `EEVEE_HOME` 覆盖。项目与设置在 Web UI 中管理。

## 开发

```bash
git clone https://github.com/ming-kang/Eevee.git
cd Eevee
npm install --ignore-scripts
npm run build          # TypeScript Project References、Web UI 与 npm 单包全量构建
npm run check          # 依赖检查、架构边界检查、typecheck、lint 与测试
npm run dev -- status  # 直接从源码运行 CLI
npm run dev:web        # 启动 Web UI Vite 开发服务器（代理至本机 Engine）
```

## 文档

- [设计文档](DESIGN.md)：愿景、原则与核心概念
- [架构文档](docs/architecture.md)：包划分、依赖边界、角色扩展装配与构建方式

## License

[MIT](LICENSE)
