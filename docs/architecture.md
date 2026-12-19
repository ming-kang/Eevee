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

## 一次委托如何推进

- **收消息**：Engine 按项目排队，避免读取附件较慢的消息被后来的输入或暂停命令抢先。带 `requestId` 时，Core 在展开模板和读取文件前查回执，在提交输入的事务里再查一次。前者让重发不依赖文件现状，后者防止并发请求重复入队。
- **派工**：Ticket 的 `running` 表示工作仍在进行，不保证模型正在生成。`WorkQueueDoc` 索引需要调度的 Ticket，排队顺序和并发名额按 Worker 计算。`RunScheduler` 从 `WorkerRunDoc` 判断谁在排队、谁在等回复，再对照 Pi 的 `LiveDoc` 推进会话。
- **收报告**：Worker 结算时，结果和需要通知 Router 的记录在同一事务中写入。`RouterFeed` 把报告交给 Router 时才从发件箱移除记录，两步之间重启也能继续。收到报告不代表验收 Ticket。

一次操作可以写入多条时间线事件。比如整单停止时，状态变化和当场结算的 Worker 共用一次 Ticket 修订（`revision`）。排队、开始运行、等待回复和已读不使手里的修订号失效。需求版本（`specVersion`）只随标题、正文或清单内容改变；勾选待办和审阅报告不会让其他 Worker 的依据过期。

## 哪些状态能用于恢复

项目的 Pi Durable 会话保存工作事实。调度和通知在项目打开时就检查待办，之后的提交只需唤醒检查，不必重放事件。Ticket 时间线可裁剪；项目 SSE 是从提交投影出的快照与增量，序号只在本次打开期间有效。

同一项目的并发请求共享一次打开结果，失败后由新请求重试。租约只保护拿到的那次会话，不跟着项目 ID 迁移。普通请求结束时释放租约，SSE 则持有到退订为止。空闲回收还要等 Core 确认没有后台工作，并在等待后复查是否有新请求。

Engine 单独保存项目列表的活动摘要和恢复标记。摘要让未打开的项目也能显示进展；标记决定启动时要检查哪些项目。会话通过校验后就标记待恢复，只有正常关闭、确认没有遗留工作并成功保存时才清除，因此不能用摘要中的运行数代替它。

## Router Memory

Pi Durable 保存会话原文和 Dreamer 整理的话题段落，Engine 为每个项目维护可从会话重建的 `router-index.sqlite`。

## 源码运行与构建

- **开发与测试**：内部包通过导出条件 `"eevee-source"` 指向 `./src/*.ts`（避免与 `@earendil-works/*` 包内的 `"source"` 字段冲突），`node --conditions=eevee-source` 直接执行源码，无需预编译。
- **校验与构建**：`npm run check` 运行依赖/边界检查、类型检查、lint 与测试；`npm run build` 编译全部包并生成 `apps/web/dist` 供 Engine 同源托管。
