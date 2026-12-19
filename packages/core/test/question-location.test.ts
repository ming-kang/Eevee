import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import type { RouterQuestion } from "@eevee/protocol";
import { openTestProject } from "./project-fixture.ts";

test("only successful Router asks are indexed; late results and old projects resume at the saved cursor", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const { harness, root, questions } = f.project;
  const first = await questions.create({ items: [{ question: "Same?" }] });
  const late = await questions.create({ items: [{ question: "Same?" }] });
  const add = (item: RouterQuestion, isError = false) =>
    harness.commit(
      (tx) =>
        tx.appendEntry(ToolResultEntry, root.id, {
          model: [
            {
              role: "toolResult",
              toolName: "ask_user",
              toolCallId: `item-${item.id}`,
              content: [],
              timestamp: Date.now(),
              isError,
              details: { kind: "ask_user", item },
            },
          ],
          data: { diagnostics: [] },
        }),
      BACKGROUND_CONTEXT,
    );
  await add(late, true);
  await harness.commit(async (tx) => {
    for (let i = 0; i < 413; i++) await tx.appendEntry(root.id, { kind: "test.unrelated" });
  }, BACKGROUND_CONTEXT);
  const found = await add(first);
  assert.deepEqual(await questions.locate(late.id), {});
  const result = await add(late);
  const project = await f.restart();
  const scans = t.mock.method(project.root, "entries");
  assert.deepEqual(await project.questions.locate(first.id), { entryId: found.id });
  assert.equal(scans.mock.calls.length, 0);
  assert.deepEqual(await project.questions.locate(late.id), { entryId: result.id });
  assert.equal(scans.mock.calls.length, 1);
  assert.equal(scans.mock.calls[0]?.arguments[0].minEntryId, found.id + 1);
});
