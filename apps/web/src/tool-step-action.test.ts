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
    const action = toolStepAction({ ...call, status }, true, open);
    assert.equal(action.kind, "record");
    assert.ok(action.record);
    action.record();
  }
  assert.deepEqual(
    visits,
    Array.from({ length: 3 }, () => [42, "send:2"]),
  );
});

test("Worker rows retain inline expansion with the optional record action", () => {
  const action = toolStepAction(call, false, () => {});
  assert.equal(action.kind, "inline");
  assert.ok(action.record);
});

test("a transient or orphan call cannot link to an unrelated history row", () => {
  for (const step of [
    { ...call, entryKey: undefined },
    { ...call, args: undefined },
  ]) {
    const action = toolStepAction(step, true, () => assert.fail());
    assert.equal(action.kind, "inline");
    assert.equal(action.record, undefined);
  }
  assert.equal(toolStepAction(call, true).kind, "inline");
  assert.equal(
    toolStepAction({ name: "read", key: "x", output: "", status: "pending" }, true).kind,
    "none",
  );
});
