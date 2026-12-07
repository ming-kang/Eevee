import assert from "node:assert/strict";
import { test } from "node:test";
import { pendingUserInputs, restoreQueuedText } from "./composer-queue.ts";

test("shows only user messages and restores withdrawn text without replacing the draft", () => {
  const inputs = pendingUserInputs([
    { id: 1, mode: "followUp", text: "notice", entryKind: "eevee.notice" },
    { id: 2, mode: "steer", text: "First\nline" },
    { id: 3, mode: "followUp", text: "Second", entryKind: "pi.user" },
  ]);
  assert.deepEqual(
    inputs.map(({ id }) => id),
    [2, 3],
  );
  assert.equal(
    restoreQueuedText("Existing draft", inputs),
    "Existing draft\n\nFirst\nline\n\nSecond",
  );
  assert.equal(restoreQueuedText("", []), "");
});
