import assert from "node:assert/strict";
import { test } from "node:test";
import { toolStepAction } from "./tool-step-action.ts";
import type { ToolStep } from "./transcript.ts";

const call: ToolStep = {
  name: "worker",
  key: "send:2",
  entryKey: "42:0",
  args: { action: "send", workerId: "w-2", message: "A long message" },
  status: "done",
  output: "ok",
};

test("a Router row opens the stored call directly, including a running call with an entry", () => {
  const visits: unknown[][] = [];
  const open = (...args: unknown[]) => visits.push(args);
  for (const status of ["done", "running", "failed"] as const) {
    const action = toolStepAction({ ...call, status }, open);
    assert.equal(action.kind, "record");
    assert.ok(action.record);
    action.record();
  }
  assert.deepEqual(
    visits,
    Array.from({ length: 3 }, () => [42, "send:2", "worker"]),
  );
});

test("a Worker row opens its record directly in the Worker pane", () => {
  const action = toolStepAction({ ...call, name: "read" }, (...args) => {
    assert.deepEqual(args, [42, "send:2", "read"]);
  });
  assert.equal(action.kind, "record");
  action.record();
});

test("a transient or orphan call cannot link to an unrelated history row", () => {
  for (const step of [
    { ...call, entryKey: undefined },
    { ...call, args: undefined },
  ]) {
    const action = toolStepAction(step, () => assert.fail());
    assert.equal(action.kind, "inline");
    assert.ok(!("record" in action));
  }
  assert.equal(toolStepAction(call).kind, "inline");
  assert.equal(
    toolStepAction({ name: "read", key: "x", output: "", status: "pending" }).kind,
    "none",
  );
});
