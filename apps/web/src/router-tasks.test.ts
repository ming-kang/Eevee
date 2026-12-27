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
  assert.match(component, /close\(true\)/);
  assert.match(component, /onClick=\{\(\) => \(open \? close\(\) : setOpen\(true\)\)\}/);

  assert.match(component, /close\(\);\s+openTasks\(taskId\);/);
  assert.match(component, /onClick=\{\(\) => go\(task\.id\)\}/);
  assert.match(component, /onClick=\{\(\) => go\(\)\}/);
  assert.match(component, /taskQuickMenuModel/);
  assert.doesNotMatch(component, /active\.length === 0 && recent\.length === 0/);
  assert.match(component, /t\("No running tasks\."\)/);
  assert.match(component, /t\("Recently finished"\)/);
  assert.match(component, /t\("View all tasks"\)/);
  assert.match(component, /t\("No background tasks\."\)/);
  assert.doesNotMatch(component, /<RunTasks/);
});

test("Task reader uses single time ordering, bounds streams, and renders exit code once", () => {
  const worker = source("worker-tasks.tsx");
  const reader = source("task-reader.tsx");
  const core = source("worker-tasks-core.ts");
  assert.match(
    core,
    /export function orderTasks\([\s\S]*?const \{ active, past \} = partitionTasks\(tasks\)/,
  );
  assert.match(worker, /orderTasks\(tasks\)/);
  assert.doesNotMatch(worker + reader, /orderTasksForReading/);
  assert.match(reader, /filterTasksByMode/);
  assert.match(worker, /previewTaskOutput/);
  assert.match(worker, /splitTaskCommand/);
  assert.match(worker, /useQuery\(loadTail, 0, enabled && !active\)/);
  assert.match(worker, /useStream\(connect, receive, enabled && active\)/);
  assert.match(worker, /enabled: enabled && !logOpen/);
  assert.match(worker, /<TaskRow\b/);
  assert.match(reader, /<TaskRow\b/);
  assert.equal(worker.match(/t\("Exit code \{code\}"/g)?.length, 1);
});

test("Worker task streams follow details open state and drop unused self-jump props", () => {
  const ticket = source("ticket-workers.tsx");
  const worker = source("worker-tasks.tsx");
  const reader = source("task-reader.tsx");
  const detailsAt = ticket.indexOf("worker-tasks-details");
  assert.ok(detailsAt > 0);
  const block = ticket.slice(detailsAt, ticket.indexOf("</details>", detailsAt));
  assert.match(block, /enabled=\{!inactive && tasksOpen\}/);
  assert.doesNotMatch(block, /onOpenTask=|hideLabel/);

  const runProps = worker.slice(
    worker.indexOf("type RunTasksProps = {"),
    worker.indexOf("export function RunTasks("),
  );
  assert.doesNotMatch(runProps, /hideLabel|liveOutput|label\?|onOpenTask/);
  assert.doesNotMatch(worker, /t\("Show task"\)|worker-tasks-heading/);
  assert.doesNotMatch(reader, /onOpenTask/);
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
  assert.match(css, /\.router-tasks-popover[^{]*\{[^}]*overflow-hidden/);
  assert.match(css, /\.router-tasks-body[^{]*\{[^}]*overflow-y-auto/);
  assert.match(css, /\.composer-add[^{]*\{[^}]*grid-row: 2/);
  assert.match(css, /\.composer-actions[^{]*\{[^}]*grid-row: 2/);
  const textareaRule = css.slice(css.indexOf(".composer-box .composer-row textarea {"));
  assert.match(textareaRule.slice(0, 300), /grid-row: 1/);
  assert.doesNotMatch(textareaRule.slice(0, 400), /font-size:\s*[\d.]+px/);

  const readerCss = source("styles/task-reader.css");
  assert.match(readerCss, /\.task-reader\s*\{[^}]*flex-col/);
  assert.match(readerCss, /\.task-reader\[hidden\]\s*\{\s*display: none/);
  assert.match(readerCss, /\.task-reader-scroll\s*\{[^}]*overflow-y-auto/);
  assert.match(readerCss, /@container \(max-width: 36rem\)/);
  assert.doesNotMatch(readerCss, /font-size:\s*[\d.]+px/);
});
