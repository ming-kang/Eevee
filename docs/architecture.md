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
| `@eevee/agent` | `packages/agent` | 基于 `pi-durable` 的 Agent 底座、模型运行时与通用扩展 |
| `@eevee/mcp` | `packages/mcp` | 配置驱动的 stdio / HTTP MCP 连接、OAuth 凭据与延迟工具发现 |
| `@eevee/core` | `packages/core` | 存储无关的项目编排（Router、Worker、任务、提问与笔记） |
| `@eevee/engine` | `packages/engine` | 本机单进程 Engine（SQLite、HTTP/SSE、文件预览与静态托管） |
| `@eevee/cli` | `apps/cli` | 本机启动器 |
| `@eevee/web` | `apps/web` | React + Tailwind 三栏工作台 |

## 上下文与历史的边界

原文以 `pi-durable` 的会话记录为准。压缩不需要打开历史索引，检索也不需要解析交接文本。

- **压缩**：Agent 包负责压缩、缓存复用和回退。Core 提供角色所需的事实和交接重点。交接里的 Ticket、提问和运行中任务只是当时的快照。
- **检索**：Core 按角色定义 `history` 的可见范围。Router 关注项目对话，Engine 首次查询时才打开 `router-index.sqlite`，可从会话记录重建。Worker 关注执行细节，直接分批读取获准的原始记录，每批重新校验权限。
- **引用**：Protocol 定义项目内的资源标识。消息链接指向原始条目，不指向检索结果的排序位置。Web 和 Router 用同一个标识定位原文。

## 笔记的边界

项目里的笔记正文按稳定 ID 独立保存，位置由每个容器的有序 ID 列表决定。日期只是容器键，空日期不创建文档。一次编辑在同一事务里校验版本、更新正文或位置；项目流只通知笔记版本，不携带笔记内容。折叠和专注属于视图。

相关笔记来自正文里的显式链接，相关讨论来自当前可见的 Router 消息及其批注来源。查询时按 History 的可见范围查找原文，包括重试后的变化，不另存一份关系图。只有 Router 的 `read` 能解析笔记和对话地址。普通文件读取不变，Worker 无权使用 `notes` 工具。
