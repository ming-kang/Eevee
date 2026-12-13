# 架构

本文档只记录高层视角与构建约定，依赖与边界规则以 `scripts/check-deps.ts` 和 `scripts/check-boundaries.ts` 为准。

## 包划分与依赖

```text
                                          @eevee/memory ────────────┐
                                                ▼                   │
                  ┌──▶ @eevee/agent ──┬──▶ @eevee/core ──┐          │
                  │                   └──▶ @eevee/mcp ───┤          ▼
@eevee/protocol ──┤                                      ├──▶ @eevee/engine ──▶ @eevee/cli
                  └──────────────────────────────────────┴──▶ @eevee/web (+ @eevee/cli)
```

| 包 | 路径 | 职责 |
|:-:|:-:|---|
| `@eevee/protocol` | `packages/protocol` | 领域契约、Schema 与 HTTP/SSE 客户端 |
| `@eevee/agent` | `packages/agent` | 基于 `pi-durable` 的 Agent 底座、模型运行时与通用扩展（包括 Worker 的 QuickJS 沙箱） |
| `@eevee/memory` | `packages/memory` | Router 的二叉森林记忆：叶表契约、压缩视图、Search / Zoom、Dreamer 与 `memory` 工具 |
| `@eevee/mcp` | `packages/mcp` | 配置驱动的 stdio / HTTP MCP 连接、OAuth 凭据与延迟工具发现 |
| `@eevee/core` | `packages/core` | 存储无关的编排逻辑（Project、Router、Note、Worker、Inbox） |
| `@eevee/engine` | `packages/engine` | 本机单进程 Engine（SQLite、HTTP/SSE、文件预览与静态托管） |
| `@eevee/cli` | `apps/cli` | 本机启动器（`ev` / `stop` / `status` / `update`） |
| `@eevee/web` | `apps/web` | React + Tailwind 三栏工作台 |

## 源码运行与构建

- **开发与测试**：内部包通过导出条件 `"eevee-source"` 指向 `./src/*.ts`（避免与 `@earendil-works/*` 包内的 `"source"` 字段冲突），`node --conditions=eevee-source` 直接执行源码，无需预编译。
- **校验与构建**：`npm run check` 运行依赖/边界检查、类型检查、lint 与测试；`npm run build` 编译全部包并生成 `apps/web/dist` 供 Engine 同源托管。
