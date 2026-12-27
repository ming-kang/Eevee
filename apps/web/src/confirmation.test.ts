import assert from "node:assert/strict";
import { test } from "node:test";
import { createConfirmation } from "./confirmation.ts";

test("a pending confirmation admits one request, not another activation or dismissal", async () => {
  const dialog = createConfirmation();
  const pending = Promise.withResolvers<void>();
  let calls = 0;
  const submit = () => {
    calls++;
    return pending.promise;
  };
  const first = dialog.submit(1, submit);
  const keyboard = dialog.submit(0, submit);
  const pointer = dialog.submit(1, submit);
  assert.equal(calls, 1);
  dialog.cancel(() => assert.fail("can't dismiss the pending request"));
  await Promise.all([keyboard, pointer]);
  pending.reject(new Error("still in use"));
  await assert.rejects(first, /still in use/);
  await dialog.submit(0, () => {
    calls++;
  });
  assert.equal(calls, 2);
});

test("a double click cannot accept a follow-up warning to stop background tasks", async () => {
  const dialog = createConfirmation();
  const decisions: string[] = [];
  await dialog.submit(1, async () => {
    decisions.push("close worker");
  });
  await dialog.submit(2, () => assert.fail("must explicitly confirm stopping tasks"));
  dialog.cancel(() => decisions.push("keep worker"));
  assert.deepEqual(decisions, ["close worker", "keep worker"]);
});
