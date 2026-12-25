import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationViewPayload } from "@eevee/protocol";
import { fileThreadsRevision } from "./file-threads.ts";

const view = (ids: number[]): ConversationViewPayload => ({
  conversation: { id: 1 },
  entries: ids.map((id) => ({ id, conversationId: 1, kind: "pi.user" })),
  docs: {},
});

test("fileThreadsRevision tracks the newest entry instead of the window's oldest entry", () => {
  const initial = fileThreadsRevision(view([10, 11, 12]), 1);
  const appended = fileThreadsRevision(view([10, 11, 12, 13]), 1);
  assert.notEqual(appended, initial);
  assert.equal(fileThreadsRevision(view([10, 11, 12, 13]), 1), appended);
});

test("fileThreadsRevision distinguishes large visit counters without collisions", () => {
  assert.notEqual(fileThreadsRevision(view([10]), 1), fileThreadsRevision(view([10]), 1001));
  assert.notEqual(fileThreadsRevision(undefined, undefined), fileThreadsRevision(view([]), 1));
  assert.notEqual(fileThreadsRevision(undefined, undefined), fileThreadsRevision(view([5]), 0));
  assert.equal(
    fileThreadsRevision(undefined, undefined),
    fileThreadsRevision(undefined, undefined),
  );
});
