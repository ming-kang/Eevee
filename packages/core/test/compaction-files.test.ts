import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type EntryId,
  type EntryRecord,
  ROOT_CONVERSATION_ID,
  type Storage,
} from "@earendil-works/pi-durable";
import { PASSIVE_COMPACTION_KIND } from "@eevee/protocol";
import { compactionFiles } from "../src/compaction-files.ts";

test("compaction files use the prior marker even when it landed after the cut and pair calls across pages", async () => {
  const conversationId = ROOT_CONVERSATION_ID;
  const call = fauxToolCall("read", { path: "source.ts" });
  const request: EntryRecord = {
    conversationId,
    id: 12 as EntryId,
    kind: "call",
    model: [fauxAssistantMessage(call, { stopReason: "toolUse" })],
  };
  const result: EntryRecord = {
    conversationId,
    id: 17 as EntryId,
    kind: "result",
    model: [
      {
        role: "toolResult",
        toolCallId: call.id,
        toolName: "read",
        content: [],
        isError: false,
        timestamp: 1,
      },
    ],
  };
  const marker = {
    conversationId,
    kind: PASSIVE_COMPACTION_KIND,
    id: 30 as EntryId,
    head: 20 as EntryId,
  };
  const previous = { ...marker, id: 25 as EntryId, head: 12 as EntryId };
  const storage: Pick<Storage, "findLatestHeadMarker" | "scanEntries"> = {
    async findLatestHeadMarker(id, at) {
      assert.equal(id, conversationId);
      return [marker, previous].find((entry) => at === undefined || entry.id <= at);
    },
    async scanEntries(query, limit, cursor) {
      assert.equal(limit, 32);
      assert.deepEqual(query, {
        conversationId,
        minEntryId: 12,
        maxEntryId: 19,
        order: "ascending",
      });
      return cursor ? { items: [result] } : { items: [request], next: { position: 1 } };
    },
  };
  assert.deepEqual(await compactionFiles(storage, conversationId, 30, context), {
    readFiles: ["source.ts"],
    modifiedFiles: [],
  });
  await assert.rejects(compactionFiles(storage, conversationId, 31, context), {
    code: "invalid_request",
  });
});
