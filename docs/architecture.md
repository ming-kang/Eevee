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

## 上下文与历史的边界

原文以 `pi-durable` 的会话记录为准。压缩与检索互不依赖：索引不可用时压缩照常完成，检索也不需要解析交接文本。

- **压缩**：Agent 包负责压缩、缓存复用和回退。Core 提供角色所需的事实和交接重点。交接里的 Ticket、提问和运行中任务只是当时的快照。
- **检索**：Core 按角色定义 `history` 的可见范围。Router 关注项目对话，Engine 首次查询时才打开 `router-index.sqlite`，可从会话记录重建。Worker 关注执行细节，直接分批读取获准的原始记录，每批重新校验权限。
- **接续**：报告已收录、失败或被停止的 Worker 收到新消息时，Core 从它的会话末尾 fork 出新 Worker。原 Worker 和报告保持不变，Ticket 状态只看接续到最后的那位；用量、改动和检索按条目所属的会话归属，继承的部分不重复计算。
- **引用**：Protocol 定义项目内的资源标识。消息链接指向原始条目，不指向检索结果的排序位置。Web 和 Router 用同一个标识定位原文。
- **旁注**：文档旁的对话只是 Router 会话的视图，不单独存储。提问带上文件、行号和前后文，追问用 `replyTo` 指向上一轮，Core 按文件从会话记录中取出这些轮次。
- **浏览**：Web 的历史树和 Router 的 `history` 共用索引。树中的工具调用等执行细节不占用对话事件编号。切换视图或跳转到原文不会分叉、回滚或改变工作上下文。
- **标记**：用户与 Router 分别在原消息上留书签，可附说明和其他消息的链接。变更作为元数据追加到会话，不改原文，也不改变当前上下文。压缩后的交接会列出最近的标记，提醒 Router 需要时回看原文；索引不可用时略过。重试后不可见的消息及其标记不再参与检索。
