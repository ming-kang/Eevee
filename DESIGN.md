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

- **`Router` / 调度者**：用户主对话入口，拥有只读工具、协作工具与提问能力，额外挂载二叉森林会话记忆。
- **`Worker` / 执行者**：与对应 `Ticket` 绑定的后台 Agent 会话，拥有读写工具、任务管理工具，可以读取需求并更新待办清单。
- **`Ticket` / 工作项**：包含标题、Markdown 正文与结构化 TODO 清单的工单，可在 `draft` 阶段与 Router 讨论打磨。
- **用户可观测、可介入**：用户通常只与 Router 对话，但随时可以起草/编辑 Ticket、观察并管理任意 Worker 的完整对话与后台任务日志。

### 原则

1. **占用人尽量少的注意力，产出尽量多的价值**：只在用户必须拍板、或有成果值得展示时主动打扰；其余时间保持安静。
2. **可观测、可控制**：每个 Worker、关联 Ticket 和后台任务都可实时观察、引导或中止。

## 核心概念

| 概念 | 代码名 | 定义 |
|:-:|:-:|---|
| 项目 | `Project` | 工作项目，可绑定多个工作目录，拥有独立的项目记忆与持久会话库 |
| 调度者 | `Router` | 用户对话主入口，使用只读工具、协作工具（`ticket` / `worker`）与二叉森林记忆 |
| 执行者 | `Worker` | 与对应 Ticket 绑定的持久后台 Agent 会话（`queued` / `running` / `idle` / `closed`） |
| 工作项 | `Ticket` | 含 Markdown 正文与结构化 TODO 的任务单（`draft` / `open` / `done` / `cancelled`） |
| 忆者 | `Dreamer` | 独立静默运行，在后台将 Router 会话整理为可逐层展开的二叉森林 |

## 协作与流转

- **草稿共创与派发**：用户或 Router 可创建 `draft` 状态的 Ticket，通过 `@ticket-xxxxxx` 引用并修订方案；就绪后由 `worker` 工具派发启动唯一绑定的 Worker，并将 Ticket 内容组装为首条 Briefing 消息。
- **需求同步与进度追踪**：Worker 可随时调用 `ticket` 工具读取任务单（`read`）或更新 TODO 进度（`todos`）；运行期间若 Ticket 正文被更新，系统自动通知 Worker 重新读取，保持 System Prompt 静态以保护缓存。
- **自然交棒**：Worker 回合结束且无活跃后台 `tasks` 进入 `idle` 时，系统自动把最终回复转交 Router；回合异常失败同样自动通知 Router。
- **后台静默**：只要 Worker 仍有运行中的后台 `tasks`，其状态保持 `running`，不打扰 Router 与用户；后台任务结束后自动唤醒该 Worker 继续处理。
- **用户提问**：只有 Router 持有 `ask_user`，可以发起提问。

## 记忆与压缩

- **Router**：原始消息完整保留，`Dreamer` 独立静默将历史摘要为完美二叉树节点；上下文达到阈值时以缓存前缀友好的方式折叠视图，需要细节时用 `zoom` 逐层探查或用 `search` 检索原文。
- **Worker**：上下文压缩时复用实时对话前缀与 `sessionId` 命中 provider prompt cache，生成带文件操作清单的检查点摘要；遇 `overflow` 或异常自动回退 `pi-durable` 原生压缩。
- **项目记忆**：由用户撰写并存储在 `engine.sqlite` 中，注入 Router 与 Worker，修改后下一次请求生效。

## 模型设置

- **角色默认**：可为 `Router`、`Worker`、`Dreamer` 分别指定默认模型与推理等级。
- **Profile**：每项预设由名称（如 `Balanced` / `Precise` / `Fast`）、绑定模型（含推理等级）与适用场景描述组成；名称与描述注入 Router，供其在派发或引导 Worker 时按任务性质直接选用。
