import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

test("Router tasks button stays in the header and never in the composer dock", () => {
  const router = source("router.tsx");
  const headerStart = router.indexOf('<div className="header-actions">');
  const headerEnd = router.indexOf("</header>", headerStart);
  assert.ok(headerStart >= 0 && headerEnd > headerStart);
  const header = router.slice(headerStart, headerEnd);
  const tasksAt = header.indexOf("<RouterTasksButton");
  const restAt = header.indexOf("{header}");
  assert.ok(tasksAt >= 0 && restAt > tasksAt);
  assert.doesNotMatch(router, /RouterTaskStrip|router-tasks-bar/);

  const dockStart = router.indexOf('className="composer-dock"');
  assert.ok(dockStart > 0);
  assert.doesNotMatch(router.slice(dockStart), /RouterTasks/);
});

test("RouterTasksProvider is the single task list source for button and center page", () => {
  const component = source("router-tasks.tsx");
  assert.match(component, /export function RouterTasksProvider\(\{/);
  assert.equal(component.match(/useTaskList\(/g)?.length, 1);
  assert.match(component, /useTaskList\(\{ projectId, owner: ROUTER_OWNER, enabled \}\)/);
  assert.match(component, /useContext\(RouterTasksContext\)/);

  const pageStart = component.indexOf("export function RouterTasksPage(");
  assert.ok(pageStart > 0);
  const page = component.slice(pageStart);
  assert.match(page, /owner=\{ROUTER_OWNER\}/);
  assert.match(page, /enabled=\{!hidden\}/);
  assert.match(page, /hidden=\{hidden\}/);
  assert.match(page, /focus=\{focus\}/);
  assert.match(page, /focus\?: \{ taskId: BackgroundTaskId \}/);
});

test("Router tasks popover is a lightweight jump menu that dismisses and restores focus", () => {
  const component = source("router-tasks.tsx");
  const buttonStart = component.indexOf("export function RouterTasksButton(");
  const buttonEnd = component.indexOf("}) {", buttonStart);
  const buttonProps = component.slice(buttonStart, buttonEnd);
  assert.match(buttonProps, /openTasks: \(taskId\?: BackgroundTaskId\) => void/);
  assert.doesNotMatch(buttonProps, /\bfocus\??\s*:/);

  assert.match(component, /usePickerPopover</);
  assert.match(component, /popover="manual"/);
  assert.match(component, /role="dialog"/);
  assert.match(component, /titleRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(component, /close\(true\)/);
  assert.match(component, /onClick=\{\(\) => \(open \? close\(\) : setOpen\(true\)\)\}/);

  assert.match(component, /close\(\);\s+openTasks\(taskId\);/);
  assert.match(component, /<TaskRow\b[^>]*enabled=\{open && !hidden\}/);
  assert.match(component, /onJump=\{\(\) => go\(task\.id\)\}/);
  assert.match(component, /onClick=\{\(\) => go\(\)\}/);
  assert.match(component, /taskQuickMenuModel/);
  assert.doesNotMatch(component, /active\.length === 0 && recent\.length === 0/);
  assert.match(component, /t\("No active tasks\."\)/);
  assert.match(component, /t\("Active"\)/);
  assert.match(component, /t\("Recently finished"\)/);
  assert.match(component, /t\("View all tasks"\)/);
  assert.match(component, /t\("No tasks yet\."\)/);
  assert.doesNotMatch(component, /<RunTasks|router-task-jump|splitTaskCommand/);
});

test("Task reader uses single time ordering, bounds streams, and renders exit code once", () => {
  const worker = source("worker-tasks.tsx");
  const reader = source("task-reader.tsx");
  const core = source("worker-tasks-core.ts");
  assert.match(
    core,
    /export function orderTasks\([\s\S]*?const \{ active, past \} = partitionTasks\(tasks\)/,
  );
  assert.match(reader, /partitionTasks\(filterTasksByMode/);
  assert.doesNotMatch(worker + reader, /orderTasksForReading/);
  assert.match(reader, /filterTasksByMode/);
  assert.match(worker, /previewTaskOutput/);
  assert.match(worker, /taskDisplayLabel\(task\.command\)/);
  assert.match(worker, /useQuery\(loadTail, 0, enabled && !active\)/);
  assert.match(worker, /useStream\(connect, receive, enabled && active\)/);
  assert.match(worker, /enabled: enabled && !logOpen/);
  assert.match(reader, /<TaskRow\b/);
  assert.match(worker, /className="task-row"/);
  assert.match(worker, /aria-expanded=\{open\}/);
  assert.match(worker, /onClick=\{onJump \?\? onToggle\}/);
  assert.match(worker, /!open && !error && active && <TaskLastLine/);
  assert.equal((core + worker).match(/t\("Exit code \{code\}"/g)?.length, 1);
});

test("Worker opens the shared task reader instead of stacking it above a live transcript", () => {
  const ticket = source("ticket-workers.tsx");
  assert.doesNotMatch(ticket, /CopyButton|<details|RunTasks|taskList\.tasks\.length/);
  assert.match(ticket, /activeTaskCount\(taskList\.tasks\)/);
  assert.match(ticket, /taskView && \(\s*<TaskReader/);
  assert.match(ticket, /focus=\{taskView.focus\}/);
  assert.match(ticket, /className="worker-detail-transcript" hidden=\{!!reader\}/);
  assert.match(ticket, /<Transcript[\s\S]+hidden=\{inactive \|\| !!reader\}/);
  assert.match(ticket, /mode="worker"/);
  assert.match(ticket, /<WorkerToolDetail[\s\S]+quote=\{quote\}/);
  assert.doesNotMatch(ticket, /<Dialog\b/);
  assert.match(ticket, /useOverlay\(.+returnToConversation\)/);
  assert.match(ticket, /opener\.current[\s\S]+focus\(\{ preventScroll: true \}\)/);
  assert.match(
    source("transcript-message.tsx"),
    /<TaskNotice task=\{item.task\} open=\{onOpenTask\}/,
  );
  const conversation = source("conversation.tsx");
  assert.match(conversation, /show\(item, event.currentTarget\)/);
  assert.match(conversation, /<LivePhase live=\{live\}/);
  assert.match(conversation, /<RunFeedback[\s\S]+retryAt=\{retryAt\}/);
  assert.match(ticket, /onOpenTask=\{openTask\}/);
  assert.doesNotMatch(ticket, /onReturn=\{setResume\}/);
  assert.match(source("task-reader.tsx"), /useFindShortcut\(scope, enabled && !hidden/);
});

test("a task link reads only a missing target after a successful list has been applied", () => {
  const list = source("task-list.ts");
  const reader = source("task-reader.tsx");
  assert.match(list, /loaded: tasks !== undefined/);
  assert.match(
    reader,
    /loaded && !error && focus && !listed.some\(\(task\) => task.id === focus.taskId\)/,
  );
  assert.match(reader, /useQuery\(loadMissing, 0, enabled && !hidden && !!missing\)/);
  assert.match(reader, /readTask\(projectId, owner, missing, \{ signal, bytes: 1 \}\)/);
  assert.match(reader, /extra.data \? \[\.\.\.listed, extra.data\] : listed/);
});

test("TaskReader locates a focused task once per focus reference without re-scrolling on updates", () => {
  const reader = source("task-reader.tsx");
  assert.match(reader, /focus\?: \{ readonly taskId: BackgroundTaskId \}/);
  assert.match(reader, /scrolledFocus\.current === focus/);
  assert.doesNotMatch(reader, /renderedIds|focusAt|\bat: number/);
});

test("Router tasks popover and task reader styles stay bounded and scale with reading size", () => {
  const css = source("styles/composer.css");
  assert.doesNotMatch(css, /\.router-tasks-bar|\.router-tasks\s*\{/);
  assert.match(css, /\.router-tasks-trigger\[data-tone="running"\]/);
  assert.match(css, /\.router-tasks-trigger\[data-failed="true"\]/);
  assert.doesNotMatch(css, /\.router-tasks-popover|\.router-task-jump/);
  assert.match(css, /\.composer-add[^{]*\{[^}]*grid-row: 2/);
  assert.match(css, /\.composer-actions[^{]*\{[^}]*grid-row: 2/);
  const textareaRule = css.slice(css.indexOf(".composer-box .composer-row textarea {"));
  assert.match(textareaRule.slice(0, 300), /grid-row: 1/);
  assert.doesNotMatch(textareaRule.slice(0, 400), /font-size:\s*[\d.]+px/);

  const readerCss = source("styles/task-reader.css");
  assert.match(readerCss, /\.router-tasks-popover[^{]*\{[^}]*overflow-hidden/);
  assert.match(readerCss, /\.router-tasks-body[^{]*\{[^}]*overflow-y-auto/);
  assert.match(readerCss, /\.task-reader\s*\{[^}]*flex-col/);
  assert.match(readerCss, /\.task-reader\[hidden\]\s*\{\s*display: none/);
  assert.match(readerCss, /\.task-reader-scroll\s*\{[^}]*overflow-y-auto/);
  assert.match(readerCss, /@container \(max-width: 36rem\)/);
  assert.doesNotMatch(readerCss, /font-size:\s*[\d.]+px/);
});
