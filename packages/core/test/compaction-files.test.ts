import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type Conversation,
  type EntryId,
  type EntryRecord,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { formatCompaction, PASSIVE_COMPACTION_KIND } from "@eevee/protocol";
import { compactionFiles } from "../src/compaction-files.ts";

test("compaction files bound each page, match a call across pages and reject inconsistent totals", async () => {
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
  function history(read: number): Pick<Conversation, "entries"> {
    const content = formatCompaction("Current work", [], {
      from: 12,
      read,
      modified: 0,
      paths: [],
    });
    const marker: EntryRecord = {
      conversationId,
      id: 30 as EntryId,
      kind: PASSIVE_COMPACTION_KIND,
      head: 20 as EntryId,
      model: [{ role: "user", content, timestamp: 2 }],
    };
    return {
      async entries(query, limit, cursor) {
        if (limit === 1) {
          assert.deepEqual(query, { minEntryId: 30, maxEntryId: 30 });
          return { items: [marker] };
        }
        assert.deepEqual(query, { minEntryId: 12, maxEntryId: 19, order: "ascending" });
        return cursor ? { items: [result] } : { items: [request], next: { position: 1 } };
      },
    };
  }
  assert.deepEqual(await compactionFiles(history(1), 30, context), {
    readFiles: ["source.ts"],
    modifiedFiles: [],
  });
  await assert.rejects(compactionFiles(history(2), 30, context), { code: "invalid_request" });
});
