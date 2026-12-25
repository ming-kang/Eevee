import assert from "node:assert/strict";
import test from "node:test";
import { liveStateOf, partialTextOf } from "../src/conversation-view.ts";
import type { ConversationViewPayload } from "../src/schemas/conversation.ts";

const viewWith = (docs: ConversationViewPayload["docs"]): ConversationViewPayload => ({
  conversation: { id: 1 },
  entries: [],
  docs,
});

test("liveStateOf reads pi.live directly and treats absent pi.live as idle", () => {
  assert.equal(liveStateOf(viewWith({})), undefined);
  assert.equal(liveStateOf(undefined), undefined);

  const live = {
    run: { taskId: 7, inputs: [], turns: 2 },
    generation: { attempt: 1, message: { role: "assistant", content: "working" } },
  };
  const doc = liveStateOf(viewWith({ "pi.live": live }));
  assert.equal(doc, live);
  assert.notEqual(doc?.run, undefined);
  assert.equal(partialTextOf(doc), "working");
});
