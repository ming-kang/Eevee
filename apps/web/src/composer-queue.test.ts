import assert from "node:assert/strict";
import { test } from "node:test";
import {
  joinedRestoredText,
  pendingUserInputs,
  queuedRowText,
  restoreQueuedText,
} from "./composer-queue.ts";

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

test("tray rows fall back to the attachment label and edits join restored text", () => {
  assert.equal(queuedRowText({ text: "hello" }, "Attachment"), "hello");
  assert.equal(queuedRowText({ text: "" }, "Attachment"), "Attachment");
  assert.equal(joinedRestoredText([{ text: "a" }, { text: "" }, { text: "b" }]), "a\n\nb");
  assert.equal(joinedRestoredText([]), "");
});
