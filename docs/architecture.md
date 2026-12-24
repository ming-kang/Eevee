# 架构

本文档只记录高层视角与构建约定，依赖与边界规则以 `scripts/check-deps.ts` 和 `scripts/check-boundaries.ts` 为准。

## 包划分与依赖

```mermaid
flowchart LR
  protocol["@eevee/protocol"]
  genui["@eevee/genui"]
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
  genui --> core
  genui --> web
  agent --> mcp
  agent --> core
  agent --> engine
  mcp --> engine
  core --> engine
  engine --> cli
```

| 包 | 路径 | 职责 |
|:-:|:-:|---|
| `@eevee/protocol` | `packages/protocol` | 领域契约、Schema 与 HTTP/WebSocket 客户端 |
| `@eevee/genui` | `packages/genui` | GenUI 的语言、组件目录与 Router 指南；Core 用它校验，Web 用它渲染 |
| `@eevee/agent` | `packages/agent` | 基于 `pi-durable` 的 Agent 底座、模型运行时与通用扩展 |
| `@eevee/mcp` | `packages/mcp` | 配置驱动的 stdio / HTTP MCP 连接、OAuth 凭据与延迟工具发现 |
| `@eevee/core` | `packages/core` | 存储无关的项目编排（Router、Worker、任务、提问与历史） |
| `@eevee/engine` | `packages/engine` | 本机单进程 Engine（SQLite、HTTP/WebSocket、文件预览与静态托管） |
| `@eevee/cli` | `apps/cli` | 本机启动器 |
| `@eevee/web` | `apps/web` | React + Tailwind 三栏工作台 |
