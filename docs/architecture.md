# 架构

本文档只记录高层视角与构建约定，依赖与边界规则以 `scripts/check-deps.ts` 和 `scripts/check-boundaries.ts` 为准。

## 包划分与依赖

```mermaid
flowchart LR
  protocol["@eevee/protocol"]
  agent["@eevee/agent"]
  mcp["@eevee/mcp"]
  core["@eevee/core"]
  engine["@eevee/engine"]
  web["@eevee/web"]
  cli["@eevee/cli"]

  protocol --> agent
  protocol --> mcp
  protocol --> core
  protocol --> engine
  protocol --> web
  protocol --> cli
  agent --> mcp
  agent --> core
  agent --> engine
  mcp --> engine
  core --> engine
  engine --> cli
```

| 包 | 路径 | 职责 |
|:-:|:-:|---|
| `@eevee/protocol` | `packages/protocol` | 领域契约、Schema 与 HTTP/SSE 客户端 |
| `@eevee/agent` | `packages/agent` | 基于 `pi-durable` 的 Agent 底座、模型运行时与通用扩展（包括 Worker 的 QuickJS 沙箱） |
| `@eevee/mcp` | `packages/mcp` | 配置驱动的 stdio / HTTP MCP 连接、OAuth 凭据与延迟工具发现 |
| `@eevee/core` | `packages/core` | 存储无关的项目编排（Router、Worker、任务、提问与今日笔记） |
| `@eevee/engine` | `packages/engine` | 本机单进程 Engine（SQLite、HTTP/SSE、文件预览与静态托管） |
| `@eevee/cli` | `apps/cli` | 本机启动器（`ev` / `stop` / `status` / `update`） |
| `@eevee/web` | `apps/web` | React + Tailwind 三栏工作台 |

## 工作台边界

Router 是项目的对话入口。建单、派工、审阅、验收与重开由 Router 工具完成。Web 读取工作记录，通过 Engine 提交 Router 消息、答复问题，以及执行停止、删除等用户控制操作。

问题在对话、黑板和项目提醒中共用同一身份。后台通知会唤醒 Router，但不必产生可见回复。界面折叠或隐藏内部协调过程，不改变底层会话和记忆。

交付链接在当前项目内按 Ticket、验收版本和可选的成果条目定位。验收记录和证据保留历史；链接指向的工作区文件不是历史快照。

## Router Memory

Pi Durable 保存会话原文和 Dreamer 整理的话题段落，Engine 为每个项目维护可从会话重建的 `router-index.sqlite`。

## 源码运行与构建

- **开发与测试**：内部包通过导出条件 `"eevee-source"` 指向 `./src/*.ts`（避免与 `@earendil-works/*` 包内的 `"source"` 字段冲突），`node --conditions=eevee-source` 直接执行源码，无需预编译。
- **校验与构建**：`npm run check` 运行依赖/边界检查、类型检查、lint 与测试；`npm run build` 编译全部包并生成 `apps/web/dist` 供 Engine 同源托管。
