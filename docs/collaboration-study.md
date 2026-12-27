# 用 Router 提需求，用黑板看工作

2026-12-27 · Eevee `4ecdb9e` 与 [Lody `d5bc82b`](https://github.com/LodyAI/Lody/tree/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f) 的界面与源码研究。本文是改版建议，不是已实现的行为，也不替代 [DESIGN.md](../DESIGN.md)。

**用户留在 Router 对话里，应该能判断：事情还在推进吗？需要我决定什么？结果在哪里？** 打开黑板是为了进一步了解工作，不应该成为完成任务的必要步骤。即使 Router 亲自完成所有工作、一个 Worker 都没启动，这条路径也要成立。

## 先看一次具体的使用过程

1. **发出请求。** 用户发两张截图和一句话。发送前、排队中、已发送和回看时，看到的都是同一句话和两张图。若图片未能送达，要明确指出是哪一张，而不是把引擎说明写进用户原话。
2. **继续对话。** Router 把研究分成四项。对话里出现「协作体验研究 · 2 项进行中 · 2 项已回复」，可展开看工作名称。后续回复更新原处，不为工具调用连发通知。用户可以接着提别的需求。
3. **打开黑板。** 能看见各项工作的状态、可核对的发现和原始依据。点结果直达那条回复，返回仍在原工单、原滚动位置。没有进展数据时宁可只写「进行中」，也不把指派说明伪装成实时动作。
4. **发生意外。** 某项运行失败，黑板显示原因。只有确实要用户做选择时，Router 才提出问题。其余工作可以继续；用户无需操作 Worker。没有自动重试的证据，就不写「正在重试」。
5. **验收交付。** Router 交付报告、文件或差异，说明验证范围和未解决事项。回看时，原始依据仍可打开。Worker 回复、工单关闭和用户验收是三件事。

![观察模式静态概念稿。左侧工单导航代替常驻文件树，中间按工作展示进展与结果，右侧保留 Router 和折叠摘要。](images/board-observation-study.png)

*概念稿，使用示例数据，非运行截图。重点是同一时间只展开一份进展明细。图中右侧为收起态，左下角可切回文件；不要求用户在工单和文件间反复切换。工作说明与结果摘要为示例文案，现有协议并不提供持续更新的每项动作。*

## 先修三个能复现的问题

### 1. 图片处理说明混进了用户原话

用两张不同纯色的 2443 × 1564 PNG、正文「对比这两张」、模型缩放上限 2000 × 2000，调用真实的 `createNodePiImages`、`buildUserMessageContent`，再把同一份内容交给 `selectQueuedInputs` 和 `reduceTranscript`。两个投影均返回两张图，正文均多出以下文字**两遍**，与现场一致：

> Resized from 2443x1564 to 2000x1280. Multiply coordinates by 1.22 to map them to the original.

[附件组装](../packages/engine/src/workspace-attachments.ts#L201-L218)把两条说明合成一个普通文本块；[队列与文本提取](../packages/protocol/src/conversation-view.ts#L45-L74)、[用户行](../apps/web/src/transcript.ts#L452-L468)和[历史投影](../packages/core/src/history/projection.ts#L29-L46)都没有可靠的来源标识。两张图各产生一条缩放说明，不是用户重复发送。这个复现不需要真实模型，也不需要超过上传大小限制。

**建议：在组装时保留来源，展示时统一投影。** 分清用户写的文本、引用与附件、模型专用说明、用户需要知道的附件失败。模型继续收到缩放坐标。队列、气泡、复制、引用、历史检索共用展示规则，避免持久化两份图片。仅在排队撤回时存在的草稿不能承担历史展示。不要用英文正则、文本块位置或删除全部说明来修复。

另一个独立问题是[浏览器对超过限制的图片转 JPEG](../apps/web/src/composer-attachments.tsx#L31-L68)。截图文字、透明度和长图的保真策略值得单独验证；保留原件与发给模型的适配版本可以并存。原文件若也超限制，要给出明确的替代操作，不能假定转文件必然成功。

### 2. 工单详情加载完，进行中变成了打开

用一个未关闭的工单，分别放入一个排队、运行、空闲的 Worker。无待答问题。调用现有 `ticketState(summarizeTicket(ticket))` 和 `ticketState(ticket)`，得到：

| Worker | 列表使用的摘要 | 详情加载后的完整工单 |
|---|---|---|
| 排队 | `running` | `open` |
| 运行 | `running` | `open` |
| 空闲 | `open` | `open` |

[完整工单](../packages/protocol/src/schemas/ticket.ts#L53-L83)有各 Worker 的活动，没有工单级 `activity`；[生成摘要时](../packages/protocol/src/ticket-summary.ts#L56-L84)才聚合。详情以 `ticket ?? summary` 为准，[标题图标和状态文本](../apps/web/src/board-detail.tsx#L313-L329)都把完整工单交给[读取 activity 的函数](../apps/web/src/board.ts#L72-L87)。这是同一份数据即可触发的确定性差异，不需要假设网络延迟。

**建议：工单标题和列表使用同一个摘要及待答判定，详情只补正文和工作行。** 首轮不改后端状态机。工单汇总可称「进行中」，具体工作行区分「排队中」和「运行中」。详情若尚未刷新，不用旧响应覆盖新摘要。后续传入状态渲染的类型应要求明确选择状态来源。

### 3. 有空间，短标题却被挤成两行

在 Windows Edge 159 无头模式，用本地已有的 Web 构建样式、16 px 根字号、支持悬停、单工单「Eevee 协作实测」及时间「刚刚」，重建最小列表 DOM。除网格布局外保持输入一致。下面是**黑板容器宽**，不是屏幕宽；数值是标题可用 CSS 像素，取整。

| 黑板宽 | 列表宽 | 现状标题宽 | 三列对照标题宽 | 现状 → 对照行数 |
|---:|---:|---:|---:|---:|
| 703 | 703 | 529 | 573 | 1 → 1 |
| 704 | 208 | 62 | 102 | 2 → 1 |
| 896 | 215 | 69 | 109 | 2 → 1 |
| 1024 | 246 | 100 | 140 | 1 → 1 |
| 1200 | 272 | 126 | 166 | 1 → 1 |

[44rem 时黑板切为分栏](../apps/web/src/styles/board-list.css#L1-L16)，此时列表最窄。即使只有一项、拖动按钮根本不渲染，[网格仍预留操作列](../apps/web/src/styles/board-list.css#L42-L64)。实验把五列改成「状态 / 标题 / 时间」，移除独立菜单占位来隔离影响，**并未验证完整菜单交互**。正式方案让时间与操作共用尾部空间；触控保留可见菜单，键盘聚焦不丢入口，长时间文案可下移。先解决空间分配，不缩字号。

截图中的两个空状态也能从结构解释：[列表判断无工单](../apps/web/src/board-list.tsx#L159-L175)，[详情独立提示选择](../apps/web/src/workbench.tsx#L705-L759)。让整个黑板先决定是否有可选内容，再决定要不要分栏。加载中、无工单、搜索无匹配、只有历史、已有未选中工单应分别处理。仅在确有发起中的打开工单操作时显示「正在创建」，不要根据 Router 忙碌推断。

## Lody：相似的外观，背后是不同的行为

对照 [并行协作图][shot]、[任务列表图][status]、[桌面与移动布局图][hero] 和固定版本源码。未运行 Lody 客户端，下面不做性能或易用性胜负判断。

| 观察到的机制 | 适合 Eevee 的取舍 |
|---|---|
| 图里的「共 10 个子对话」对应[创建列表][created]。[超过 5 项默认限高，可展开][expand]；只合并纯同类进度，混合操作另有[按目标归一的面板][mixed]。 | 保留一行一项、可自行展开；在窄聊天栏优先「显示其余 N 项」，避免滚轮卡在嵌套列表。失败、问题和最终交付不能折没。 |
| [创建行][operation]的状态属于发起操作的那一轮。[子代理任务面板][agent]是另一种机制；[会话列表][live]还会聚合子页的实时活动。 | 一次派发成功不代表研究成功。Eevee 的 Worker 可以接受追问，旧对话需要固定证据，黑板需要当前状态。不要把三种机制合并成一棵永久展开的 Agent 树。 |
| [收件箱][inbox]把需处理事件与普通未读分层，并抑制当前正在看的会话的重复提醒。 | Eevee [已有跨项目提醒策略](../apps/web/src/attention.ts#L45-L96)。沿用现有提问入口，不再增加一个收件箱；失败可见，是否打断用户看是否真需要用户操作。 |
| [完成轮的过程折叠][prose]保留尾答和中断内容；[终端预览][log]从末尾有界读取，分别限制总字节、行数和单行。 | 复用已有[步骤组、耗时、差异和失败数](../apps/web/src/transcript-work.tsx#L204-L298)。成功收尾再压缩过程，尊重手动展开；[长输出](../apps/web/src/tool-step.tsx#L32-L52)先显示结尾，标明是预览还是源头已截断。复制时明确范围，不承诺拿不到的全文。 |
| [图像策略][picture]区分照片和需保真的内容；[抽屉][drawer]关闭时验证原焦点是否仍可见；[临时收起状态][compact]与偏好分开。 | 避免把传输优化当作用户输入。临时让出文件树不覆盖用户偏好；从工作行跳到报告再返回时恢复行、视口和焦点，原行消失时回到最近有效位置。 |
| [会话内容加载][hydration]先保留尾部 40 轮、视区两侧预取，另有[渲染窗口][virtual]。这是两种成本。 | Eevee 已做[按帧合并和续传](../apps/web/src/conversation.tsx#L96-L152)、[分页与补洞](../apps/web/src/use-transcript-history.ts#L32-L111)。先量常驻 DOM、内存和定位，别为追求组件相似而重写滚动引擎。 |

## 改版约束：三处界面，各回答一个问题

### Router：这次委派发生了什么？

- 在现有工具组中识别委派，不要求 Router 手写一张卡。[启动结果](../packages/core/src/extensions/router-worker.ts#L145-L172)含 `ticketId`、`workerId`，[步骤](../apps/web/src/transcript.ts#L294-L327)保留工具调用标识和 `details`。第一步验证直调、批量、嵌套与重放的字段；缺证据就退回现有工具摘要，禁止解析自然语言猜 ID。
- 按本轮和工单归组，行以调用标识去重。启动与追加指令是不同事件，同个 Worker 不应因此被计成两人。派发成功可写「已派发」，不能直接写「已完成」。不在旧轮持续挂载当前状态；如提供实时入口，明确标为「查看当前进展」。
- 结果链接优先用固定的 `eevee:w-N/m-M`；`eevee:w-N` 是会变化的会话入口。无法确认某回复对应哪次派发时，只提供会话入口，不把最新回复补进旧轮。保留[后台协调降噪](../apps/web/src/transcript.ts#L887-L933)，不直接搬运内部通知、提示词或完整工具输出。
- 有真实待答问题时，展示问题及回答入口，不另造一套答复状态。失败时先说影响和下一步，可展开技术信息。用户已经向上滚动时，新进度不能强制回底。

### 黑板：现在进行到哪里？

- 先改已选工单的概览，无需先改全局导航。顺序：**标题与状态 → 待答或影响工作的异常 → 工作行与结果 → 原文、相关对话和用量**。无 Worker 时保留有意义的正文。只在显示时去掉重复的开头标题，不能改写工单或误删后面的章节。
- 工作行用工作名称识别，ID、模型和管理操作退到详情。行内不因状态变化反复重排。`queued` 排队，`running` 运行，空闲且有回复显示「已回复」，空闲无回复不冒充完成。失败信息和历史结果可以同时存在。后台命令单列为附属信息，不计为 Worker；工单的 `closedAt` 只说明关闭。
- 现有[详情读取](../apps/web/src/board-detail.tsx#L68-L84)与[工作列表](../apps/web/src/ticket-workers.tsx#L41-L97)已足以做基本版。`lastWorker` 的默认算法按 `startedAt` 找有回复或失败的工作，不是按回复时间排序；它既不是「刚刚完成」的保证，也不是「正在读取某文件」。没有时间戳就不要拼精确时间线。
- [项目状态更新](../packages/core/src/project-state.ts#L295-L365)并不逐条发布工具动作。不要给所有工单、所有 Worker 开流或定时拉日志。先让详情按需[订阅执行记录](../apps/web/src/ticket-workers.tsx#L177-L207)。若实测只看标题和状态仍不足，再评估仅为可见工单提供有界动作摘要，含来源、时间和过期规则；断线时标为上次更新。

### 工作台：如何查看依据并回到原处？

- 比较两个可独立验证的方案：A 保留现有文件树、工单列表、详情、对话，只修列表并把进展前置；B 如概念稿，观察黑板时左侧展示工单，文件树按需切回。**先测 A**；B 多出切换文件的成本，尤其要测边读代码边看进度，不应直接替换用户已有布局。
- 保留 [Eevee 当前宽窄模式](../apps/web/src/layout.ts#L1-L23) 和阅读位置。紧凑时列表与详情单页切换；打开报告或文件后返回来源，不重置草稿或展开项。抽屉测试 Tab、Shift+Tab、Esc、触屏及原触发器已卸载的情况，[现有焦点归还](../apps/web/src/workbench-panes.tsx#L24-L35)仅尝试一次。
- 延续[纸色、暖色强调、正文和界面分字体](../apps/web/src/styles/tokens.css#L63-L82)。标题和状态优先，时间与用量次级。选中、运行、失败、待答不能只靠颜色或旋转区分。中文主界面用「工单」「工作进展」「已回复」；技术详情保留 Worker 和可复制的 ID。

## 建议实施与验收顺序

| 批次 | 独立交付 | 放行条件 |
|---|---|---|
| 1A · 消息可信 | 从输入组装到展示投影，单独修图片说明 | 两图、纯图、处理失败、用户自己输入同样英文；排队、撤回、刷新、复制、引用、历史都符合预期；模型仍有坐标说明。 |
| 1B · 状态可信 | 统一工单标题与列表状态；修空态与列表预留 | 首次加载 → 详情返回 → 排队转运行 → 待答 → 回复 → 追加 → 关闭，列表与标题无矛盾；空列表只有一个提示。 |
| 2 · 黑板观察 | 选中工单首屏可见工作行，复用深链和已有详情 | 0、1、4、10 项；无需切 Tab 看分工。失败与正常回复同时可见，旧回复可定位。打开 10 项不自动订阅 10 条执行流。 |
| 3 · 对话摘要 | 原生委派摘要、手动展开、证据入口 | 两工单交错、同人追加、失败后再发、跨页重放都不串单；打开旧对话不漂移，不重复播报。 |
| 4 · 工作台试用 | 比较 A/B，验证导航和视觉 | 在 1280 与 1440 宽桌面、窄窗口、触屏及放大字体下重复查看报告、返回、打开文件、继续输入；记录点击数、误判和丢焦点次数。 |
| 5 · 有数据再优化 | 长输出、长历史、断线恢复 | 探测长单行日志、连续上翻 10 页、3000 轮历史、断网 30 秒后补发；记录挂载行数、堆、帧耗时和锚点偏移。若增长明显才做窗口回收，同时保住查找、定位、选择与复制。 |

先用原始截图中的任务做同场对照：**不点管理入口，能否说出正在做什么、哪些工作有了结果、是否需要自己介入？能否打开一条依据后原路返回继续聊？** 这比比较一屏放了多少控件更有意义。

### 证据范围

本轮运行了 14 个相关测试文件，170 项通过。Web 覆盖 `board`、`board-list`、`board-order`、`navigation-core`、`project-events`、`ticket-reads`、`question-transcript`、`transcript-history`、`transcript-tools`、`transcript`、`worker-targets`、`attention-and-readiness`；另有 Engine `image-fit`、Core `parallel-workers`。这是改动前的基线，不能代替上述跨层复现。浏览器宽度对照是局部 CSS 实验，不是整机性能或完整交互测试。正式修复前应先将对应复现落成失败测试。

[shot]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/site-docs/public/_docs-assets/readme-orchestrate-zh-light.webp
[status]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/site-docs/public/_docs-assets/readme-status-zh-light.webp
[hero]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/site-docs/public/_docs-assets/readme-hero-en-light.webp
[created]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/ai-gui/created-session-list.tsx#L31-L71
[expand]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/ai-gui/created-session-list.tsx#L104-L180
[mixed]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/ai-gui/session-activity-panel.tsx#L127-L212
[operation]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/ai-gui/created-session-operation-card.tsx#L194-L274
[agent]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/ai-gui/subagent-task-panel.tsx#L170-L281
[live]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/sessions/session-list-rows.ts#L236-L267
[inbox]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/inbox/sources/session-inbox-source.tsx#L79-L152
[prose]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/ai-gui/README.md#L6-L16
[log]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/views/src/conversation/terminal-preview.ts#L3-L87
[picture]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/lib/session-image-compression.ts#L332-L341
[drawer]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/compact-navigation-dialog.tsx#L53-L82
[compact]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/atoms/layout-state.ts#L70-L78
[hydration]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/hooks/use-conversation-stream-items.ts#L14-L41
[virtual]: https://github.com/LodyAI/Lody/blob/d5bc82b69fdc3924764f6d88c6543c84e5f8dc6f/packages/components/src/components/ai-gui/conversation-list/engine-conversation-scroller.tsx#L770-L789
