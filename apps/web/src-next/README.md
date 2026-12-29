# Eevee WebUI · M1 协作契约

- 仓库根目录：`npm run dev:next -w apps/web` → http://127.0.0.1:5191/ 。
- `EEVEE_ENGINE_URL` 默认 `http://127.0.0.1:13301`。只用同源 `/api`，别直连数据库、别启停日用 Engine。
- `npm run build:next -w apps/web` 只构建 `next.html` 到 `dist-next`。旧 `src/` 和 `:5173` 保持独立。
- 只编辑分配给自己的目录（含局部 CSS、labels、测试），保留命名导出。不要改 `app.tsx`、`ui/`、`store/` 或其他共享文件，扩展点先找 Router。
- `surfaces/contracts.ts` 的 `SurfaceProps` = `{active: boolean}`。`active=false` 时停查询、流、重计算和快捷键。中栏同一时刻只挂一个页面，移动端隐藏栏可能仍挂载。
- `TicketSurface` 的成员页内嵌 `../workers/WorkersPanel.tsx`；有 `workerId` 时壳改为渲染 `WorkerSessionSurface`。
- `ChatPanel` 自带 Router 标题栏及 `../../composer/Composer.tsx` 的 `Composer({projectId,active})`；`TasksHeaderButton({projectId})` 在中栏顶栏。
- 根部常驻无参 `shell-overlays/GlobalOverlays.tsx`，负责命令面板、快捷键、灯箱和 `route.questionId` 提问弹窗。提问组件归 `questions/`。

## 路由

`route.ts` 导出 `RouteState`、`RouteTarget`、`ProjectRoute`、`parseHash`、`formatHash`。`router-store.ts` 导出：

```tsx
const route = useProjectRoute(); // 项目内必有 projectId；全局 Settings 和 overlays 用 useRoute()
const {projectId} = route;
navigate({ projectId, view: "ticket", ticketId, tab: "workers" });
navigate({ projectId, view: "ticket", ticketId, workerId });
navigate({ projectId, view: "tasks", ticketId, workerId, taskId });
navigate({ projectId, view: "file", ws: file.workspace, path: file.path });
navigate({ ...route, q: query || undefined }, { replace: true });
```

- `navigate` 接受完整目标或 hash 字符串，不自动合并。锚点用 `href={formatHash(target)}`。视图为 `projects | board | ticket | tasks | history | file | settings`。
- `#/p/:projectId/ticket/:ticketId`，`?worker=w-…&tab=overview|workers`；`#/settings` 或项目内 `settings?section=…`。
- `/tasks` 默认 Router，`?ticket=t-…` 指定 Ticket，追加 `&worker=w-…` 指定 Worker，`&task=task-…` 定位任务。Worker 会话顶栏的任务按钮传 `ticketId` 和 `workerId`。
- 查询字段 `workerId/taskId/questionId` 对应 `worker/task/question`，其余 `tab/ws/path/section/q/panel/entry/mode/date` 同名。`panel=sidebar|chat` 为窄屏切栏，省略即中栏。
- 使用协议的 `ProjectId/TicketId/WorkerId/BackgroundTaskId/QuestionId`，对不可信字符串先 `.is()`；`path` 传原文，勿重复编码。
- `useRouteParam("q")` 仅订阅所需字段；非 React 有 `getRoute()`、`subscribeRoute(fn)`。不以 state 镜像 URL；异步跳转前检查 `getRoute()===发起时的route`，过期直接丢弃。

## 请求与共享订阅

- `lib/client.ts` 导出 `client`（`createEeveeClient({baseUrl:""})` 已加 `/api`）、`requestRaw("/projects/…",{signal})` → Response、`fetchBinary(path,signal)` → Blob。原始路径不带 `/api`。
- `lib/use-query.ts` 的 `useQuery(key,active,signal=>client.…(...,signal))` 返回 `{data,loading,error,refresh}`。key 要涵盖请求的所有变量，切换或隐藏会取消旧请求。
- `store/projects-store.ts`：`useProjects()` → `{projects,unreadable,summaries,loading,error,streamError,refresh}`；所有项目共一条 summary WS。
- `useProject(projectId,{active})` = `useProjectSnapshot` → `{tickets,questions,counts?,router?,revisions?,history?,seq?,reconnects,connection,error?,removed?}`。每项目一条 events WS；非 React 用 `subscribeProject(id,fn)` / `retainProjectStream(id)`，返回释放函数。
- `tickets` 仅为最新服务端窗口。分页 `client.getProjectHistory(projectId,history,signal)` 返回下一页及游标，按 ID 去重，实时窗口优先；删除后别让旧分页复活已不存在的条目。
- `store/ticket-store.ts`：`useTicket(projectId,ticketId,{active})` → `{ticket?,error?,loading,refresh}`，按 ticket revision 共享读取。`ticket.content` 含 Markdown 标题，`ticketTitle(content)` 来自协议。
- `owner:AgentRef` 为 `{kind:"router"}` 或 `{kind:"worker",ticketId,workerId}`；内联对象也共享同一订阅。所有流用协议 WS，组件不要自行建连接。
- `store/agent-store.ts`：`useAgent(projectId,owner,{active})` → `{view?,live?,entries,items,hasOlder,loadingOlder,historyError?,loadOlder,fillGap,connection,error?}`。
- `view` 是最新协议窗口及 docs；`entries` 为已合并历史，`items` 为含 `earlier/gap/entry` 的协议 TranscriptItem。`loadOlder()` 或 `fillGap(gap)` 按需补页，不要自己拼接补丁。
- `store/tasks-store.ts`：`useTasks(projectId,owner,{active})` → `{tasks,activeTasks,finishedTasks,loaded,loading,error?,refresh,update}`。写操作返回 `task` 后 `update(task)`。列表 limit=100（包含全部活跃及至多 100 个窗口终态）。
- `useTaskLog(projectId,owner,taskId,{enabled})` → `{task?,text,totalBytes,endByte,truncated,done,connection,error?}`，详情共享带尾部回放的 WS；不要给每行都开 WS。`client.readTask` 可读静态分页或过滤。
- `client.streamTask` 使用 `/tasks/:id/stream`。`API_PREFIX + taskLogPath(projectId,owner,taskId)` 只用于 HTTP 下载 `/log`。流状态 `connecting | open | closed | error`。
- 发送只在用户确认后 `client.sendRouterMessage(projectId,{text,requestId:crypto.randomUUID(),mode:"followUp"},signal)`。`mode` 可为 `steer`；同一提交重试用同一 requestId。`stopRouter`/`withdrawRouterInput` 返回 `restored`。
- 工单开关操作先按不可变目标预读最新 revision，取消上次预读且丢弃过期结果，确认后 `client.closeTicket(projectId,ticketId,{revision,requestId},signal)`，不要读新路由充当旧操作目标。

## UI 与可访问性

只从 `../../ui/index.ts` 引共享组件。输入组件在自己的 `onKeyDown` 消费 Esc 时调用 `preventDefault()`，不要在 document 捕获阶段拦截。

```tsx
<Button variant="solid" size="sm" loading={saving}>保存</Button>
<IconButton aria-label={label} onClick={open}><Plus size={16}/></IconButton>
<SegmentedControl label={label} value={tab} options={options} onChange={select}/>
<Dialog open={open} title={title} onClose={close} width="md" footer={actions}>{children}</Dialog>
<MenuButton label={label} items={[{label,onSelect},"separator",{label:remove,danger:true,onSelect:del}]}/>
<TaskStatusBadge status={task.status}/><WorkerStatusIcon status={worker.failure?"failed":worker.activity}/>
<ErrorBanner error={error} onRetry={refresh}/>
<EmptyState title={title} description={detail} icon={icon} action={action}/>
```

- `Button` 与 `IconButton`：`ghost | subtle | outline | solid`，`sm | md`。`SegmentedControl<T>` 默认 group，`semantics="tabs"` 用 tablist；`options` 可带 `count/badge/ariaLabel/id/controls`，内置方向键。
- `TaskStatusIcon/Badge`、`WorkerStatusIcon/Badge` 共用 `taskStatusLabel(status,locale)`、`workerStatusLabel(status,locale)`。不要再造状态颜色图标表。
- `pushToast({title,detail,tone:"success",action:{label,run}})`；捕获异常用 `errorToast(title,error)`，原因走单独的 detail，不要只传动作标题。
- `lib/scroll-memory.ts`：`useScrollMemory(key,ref,active && ready,"start")`，首次定位可传 `"end"`。key 包含项目与文档/会话 ID。每面板一个纵向滚动容器、一个读位所有者。
- 壳给每个 surface 一个可收缩网格单元。可用 `.panel-stack` + `.panel-scroll`，及 `.panel-inset/.panel-toolbar/.panel-title/.panel-meta/.panel-prose`；不要再套外层滚动条。

## 外观、文案与测试

- `store/settings-store.ts`：`useThemeSettings()` → `preset/preference/scheme/fontSize/proseFont/locale` 及对应 `setPreset/setPreference/setFontSize/setProseFont/setLocale`。外观和语言是 localStorage 偏好，不在 EngineSettings 中；5191 与 5173 存储隔离。
- `i18n.ts`：`const locale=useLocale()` 为 `"zh-CN" | "en"`。少量用 `pickLabel(locale,中文,英文)`；模块内建 `labels.ts` 导出 `const labels={"zh-CN":{…},en:{…}}`，使用 `labels[locale]`。不要改共享词典。
- CSS 就近 `import "./…css"`，类名加模块前缀，无全局覆盖或 `!important`。`styles/tokens.css` 是唯一色板来源，四预设明暗皆测。
- `--bg-canvas/sidebar/surface/raised/sunken/hover/active`、`--border/--border-strong`、`--text-primary/secondary/tertiary`、`--accent/--accent-soft/--accent-fg/--link`、`--danger/--danger-soft/--success/--warning`。
- `--bubble-user/router/worker`、`--bubble-router-border`、`--focus-ring/--overlay-bg`、`--shadow-sm/md/lg`、`--radius-xs/sm/md/lg/xl/pill`。
- `--font-ui/prose/mono`；UI 永远用 `--ui-text-2xs/xs/sm/md`（11/12/13/14px），正文及代码内容才用 `--reading-size` 和 `--reading-line`。320px 可用，无横向溢出，粗指针目标至少 44px。
- 新测试只测纯逻辑、实际 DOM 或浏览器行为，禁止读源码字符串断言。`node --conditions=eevee-source --test 路径.test.ts`；`npx tsc -p apps/web/tsconfig.json --noEmit`；`npx biome check --write 自己的目录`。
- 真实数据验收只读。不要发消息、关闭用户工单或修改后端设置；任何写验证须另行授权并隔离。不要安装依赖、复用旧前端或提交共享文件。
