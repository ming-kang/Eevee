# 设计

本文档作为 Eevee 的高层设计，记录愿景、核心概念与关键取舍；具体实现以代码为准。

## 愿景

### 背景

一项长期工作往往由许多性质不同的子任务组成，以单一 Agent Session 为工作形态会遇到瓶颈：

1. **人的注意力有限**：单任务的上限取决于模型能力，多任务的上限取决于人的注意力。
2. **模型注意力涣散与串行阻塞**：长耗时任务（仿真、编译、测试）会阻塞前台对话，不同任务的中间过程混在同一上下文里也会拉低质量。
3. **长上下文成本**：超出 Prompt Cache TTL 后，持续增长的上下文会带来高昂的 `Input` / `CacheWrite` 开销。

### 设想

Eevee 是一个基于 `pi-durable` 构建的 Proactive Agent，Router 与 Worker 拥有不同工具与压缩策略：

- **`Router` / 调度者**：用户主对话入口，拥有只读工具、协作工具（面向 `Ticket`）与提问能力，额外挂载二叉森林会话记忆。
- **`Ticket` / 工作项**：集需求规范（标题、Markdown 正文、条目级 TODO）、执行会话与后台任务于一体的唯一协作对象，可在 `draft` 阶段与 Router 讨论打磨。
- **`Worker` / 执行角色**：`Ticket` 启动后在后台运行该工作项的 Agent 角色（非独立实体），拥有读写工具、任务管理工具与条目级 TODO 更新能力。
- **`Inbox` / 待办收件箱**：统一承载所有需要用户决策或关注的事项（`question`、`review`、`failure`），作答或忽略后自动回流 Router。
- **用户可观测、可介入**：用户通常只与 Router 对话，但随时可以通过 `Router` / `Tickets` / `Inbox` 三个入口起草/编辑 Ticket、直接观察/引导/暂停任意 Ticket 的执行会话与后台任务日志。

### 原则

1. **占用人尽量少的注意力，产出尽量多的价值**：只在用户必须拍板、或有成果值得展示时主动打扰；其余时间保持安静。
2. **可观测、可控制**：每个 Ticket 的规范、执行会话和后台任务都可实时观察、引导、暂停、重试或终止。

## 核心概念

| 概念 | 代码名 | 定义 |
|:-:|:-:|---|
| 项目 | `Project` | 工作项目，可绑定多个工作目录，拥有独立的项目记忆与持久会话库 |
| 调度者 | `Router` | 用户对话主入口，使用只读工具、面向 `Ticket` 的协作工具与二叉森林记忆 |
| 工作项 | `Ticket` | 需求、执行与后台任务合一的核心对象（状态 `draft` / `open` / `done` / `cancelled`，含版本乐观锁与条目级 TODO） |
| 执行者 | `Worker` | 执行 `Ticket` 的后台 Agent 运行角色（无独立数据库实体或公开 ID） |
| 待办收件箱 | `Inbox` | 统一承载需要用户响应的 `question` / `review` / `failure` 事项 |
| 忆者 | `Dreamer` | 独立静默运行，在后台将 Router 会话整理为可逐层展开的二叉森林 |

## 协作与流转

- **草稿共创与启动**：用户或 Router 可创建 `draft` 状态的 Ticket，通过 `@ticket-xxxxxx` 引用并修订方案；就绪后直接启动该 Ticket（`start`），将 Ticket 内容组装为首条 Briefing 消息并分配执行会话。
- **需求同步与并发安全**：用户编辑正文/标题带 `expectedRevision` 乐观锁，Worker 仅做条目级 TODO 更新（`add` / `update` / `remove` / `move`），避免相互覆盖；运行期间正文变更会自动通知执行会话重新读取，保持 System Prompt 静态以保护缓存。
- **自然交棒**：Worker 回合结束且无活跃后台 `tasks` 进入 `idle` 时，系统自动把最终回复转交 Router；回合异常失败则记录失败状态、通知 Router 并写入 `failure` Inbox。
- **原子失效**：用户或 Router 对 Ticket 执行 `cancel` / `accept` / `retry` 时，在事务内原子撤回 Router 提交队列中尚未消费的陈旧通知，并将关联待处理 Inbox 置为 `expired`。
- **后台静默**：只要 Ticket 仍有运行中的后台 `tasks`，其执行保持 `running`，不打扰 Router 与用户；后台任务结束后自动唤醒同一会话继续处理。
- **用户提问**：只有 Router 持有 `ask_user`，发起提问后写入 `Inbox` 并向用户展示。

## 记忆与压缩

- **Router**：原始消息完整保留，`Dreamer` 独立静默将历史摘要为完美二叉树节点；上下文达到阈值时以缓存前缀友好的方式折叠视图，需要细节时用 `zoom` 逐层探查或用 `search` 检索原文。
- **Worker**：上下文压缩时复用实时对话前缀与 `sessionId` 命中 provider prompt cache，生成带文件操作清单的检查点摘要；遇 `overflow` 或异常自动回退 `pi-durable` 原生压缩。
- **项目记忆**：由用户撰写并存储在 `engine.sqlite` 中，注入 Router 与 Worker，修改后下一次请求生效。

## 模型设置

- **角色默认**：可为 `Router`、`Worker`、`Dreamer` 分别指定默认模型与推理等级。
- **Profile**：每项预设由名称（如 `Balanced` / `Precise` / `Fast`）、绑定模型（含推理等级）与适用场景描述组成；名称与描述注入 Router，供其在派发或引导 Worker 时按任务性质直接选用。
