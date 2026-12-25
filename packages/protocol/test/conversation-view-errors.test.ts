import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConversationView } from "../src/conversation-view.ts";
import type { ConversationViewPayload } from "../src/schemas/conversation.ts";

const viewWith = (docs: ConversationViewPayload["docs"]): ConversationViewPayload => ({
  conversation: { id: 1 },
  entries: [],
  docs,
});

test("parseConversationView throws a clear error on invalid pi.live instead of reporting idle", () => {
  const invalidLiveDocs = [
    { tools: [{ callId: "x", name: "bash", status: "bogus" }] },
    { run: "not-a-run" },
    { generation: { message: { role: "assistant", content: [{ type: "mystery-block" }] } } },
    "corrupted",
  ];
  for (const piLive of invalidLiveDocs) {
    assert.throws(() => parseConversationView(viewWith({ "pi.live": piLive })), /pi\.live/);
  }

  const view = viewWith({
    "pi.live": {
      run: { taskId: 7, turns: 2 },
      generation: { message: { role: "assistant", content: "working" } },
    },
  });
  assert.equal(parseConversationView(view).live.busy, true);
});

test("parseConversationView keeps absent pi.live idle and tolerates non-critical optional doc failures", () => {
  const absent = parseConversationView(viewWith({}));
  assert.equal(absent.live.busy, false);

  const validLive = { run: { taskId: 1, turns: 1 } };
  const parsed = parseConversationView(
    viewWith({
      "pi.live": validLive,
      "pi.inbox": { items: [{ id: "bad", mode: "steer" }] },
      "pi.agent": { maxTurns: 0 },
      "pi.usage": "broken",
    }),
  );
  assert.equal(parsed.live.busy, true);
  assert.deepEqual(parsed.queuedInputs, []);
  assert.deepEqual(parsed.agent, {});
  assert.equal(parsed.usage, undefined);
});
