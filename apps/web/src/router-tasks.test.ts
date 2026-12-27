import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

test("Router tasks live in the header before search and never in the composer dock", () => {
  const router = source("router.tsx");
  const headerStart = router.indexOf('<div className="header-actions">');
  const headerEnd = router.indexOf("</header>", headerStart);
  assert.ok(headerStart >= 0 && headerEnd > headerStart);
  const header = router.slice(headerStart, headerEnd);
  const tasksAt = header.indexOf("<RouterTasksButton");
  const restAt = header.indexOf("{header}");
  assert.ok(tasksAt >= 0 && restAt > tasksAt);
  assert.match(header, /focus=\{taskFocus\}/);
  assert.doesNotMatch(router, /RouterTaskStrip|router-tasks-bar/);

  const dockStart = router.indexOf('className="composer-dock"');
  assert.ok(dockStart > 0);
  assert.doesNotMatch(router.slice(dockStart), /RouterTasks|taskFocus/);
  assert.match(router, /onOpenTask=\{openRouterTask\}/);
});

test("Router tasks popover dismisses and restores focus through shared overlay primitives", () => {
  const component = source("router-tasks.tsx");
  assert.match(component, /usePickerPopover</);
  assert.match(component, /popover="manual"/);
  assert.match(component, /role="dialog"/);
  assert.match(component, /close\(true\)/);
  assert.match(component, /onClick=\{\(\) => \(open \? close\(\) : setOpen\(true\)\)\}/);
  assert.match(component, /focusTask=\{focus\}/);
  assert.match(component, /enabled=\{!hidden\}/);
  assert.match(component, /t\("No background tasks\."\)/);
  assert.match(component, /api\.killTask|RunTasks/);
});

test("Router tasks popover and composer styles stay viewport bounded and in rem units", () => {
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
});
