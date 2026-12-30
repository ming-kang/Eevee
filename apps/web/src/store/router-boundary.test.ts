import assert from "node:assert/strict";
import test from "node:test";
import type { TreePage, TreeQuery } from "@eevee/protocol";
import { earlierDialogue } from "./router-boundary.ts";

test("a tool-only tail uses only bounded, earlier user, assistant and collaboration landmarks", async () => {
  const queries: TreeQuery[] = [];
  const read = async (q: TreeQuery): Promise<TreePage> => {
    queries.push(q);
    const entryId = q.source === "worker" ? 5501 : q.source === "user" ? 800 : 3212;
    return {
      conversationId: 1,
      older: true,
      newer: true,
      rows: [
        {
          source: q.source === "worker" ? "question" : "assistant",
          entryId,
          at: 600,
          preview: "brief",
          marks: [],
        },
      ],
    };
  };
  assert.equal(await earlierDialogue(read, 1, 8000), 5501);
  assert.deepEqual(queries.map((q) => q.source).sort(), ["assistant", "user", "worker"]);
  assert.ok(queries.every((q) => q.before === 8000 && q.limit === 1 && q.mode === "all"));
  assert.equal(await earlierDialogue(read, 1, 700), undefined);
  assert.equal(await earlierDialogue(read, 2, 8000), undefined);
});
