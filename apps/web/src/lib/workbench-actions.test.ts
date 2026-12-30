import assert from "node:assert/strict";
import test from "node:test";
import { onAction, runAction, type WorkbenchAction } from "./workbench-actions.ts";

test("focus requests reveal the right pane before its control receives focus", (t) => {
  const received: WorkbenchAction[] = [];
  for (const action of ["show-sidebar", "file-search", "show-chat", "focus-composer"] as const) {
    t.after(onAction(action, () => received.push(action)));
  }
  runAction("file-search");
  assert.deepEqual(received, ["show-sidebar", "file-search"]);
  runAction("focus-composer");
  assert.deepEqual(received, ["show-sidebar", "file-search", "show-chat", "focus-composer"]);
});

test("file find leaves browser search available unless the reader accepts it", () => {
  assert.equal(runAction("find-file-content"), false);
  const ignore = onAction("find-file-content", () => {});
  assert.equal(runAction("find-file-content"), false);
  const accept = onAction("find-file-content", (event) => event.preventDefault());
  assert.equal(runAction("find-file-content"), true);
  accept();
  assert.equal(runAction("find-file-content"), false);
  ignore();
});

test("unmounted command listeners do not respond to later requests", () => {
  let calls = 0;
  const unsubscribe = onAction("commands", () => {
    calls++;
  });
  runAction("quick-open");
  runAction("commands");
  unsubscribe();
  runAction("commands");
  assert.equal(calls, 1);
});
