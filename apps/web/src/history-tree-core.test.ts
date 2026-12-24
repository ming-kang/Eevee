import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MARK_REFERENCE_LIMIT,
  QuestionId,
  type TreePage,
  type TreeRow,
  WorkerId,
} from "@eevee/protocol";
import {
  editMark,
  pageQuery,
  toggleReference,
  treeFocus,
  treeGroups,
  treePreview,
  treeSelection,
} from "./history-tree-core.ts";
import { reduceTranscript, silenceBackgroundCoordination } from "./transcript.ts";
import { focusRowKey } from "./transcript-targets.ts";

function row(entryId: number, day = "2026-07-01", source: TreeRow["source"] = "user"): TreeRow {
  return {
    entryId,
    at: new Date(`${day}T00:00:00`).getTime(),
    preview: "Request",
    source,
    marks: [],
  };
}

test("folding time branches skips their rows without losing the selected original", () => {
  const rows = [row(21, "2026-07-02"), row(19), row(18), row(10, "2026-06-30")];
  const { months, visible } = treeGroups(rows, new Set(["2026-07-01"]));
  assert.deepEqual(
    months.map(({ month, days }) => [month, days.length]),
    [
      ["2026-07", 2],
      ["2026-06", 1],
    ],
  );
  assert.deepEqual(visible, [rows[0], rows[3]]);
  assert.equal(treeSelection(visible, 19), rows[3]);
  assert.equal(treeSelection(rows, 19), rows[1]);
  assert.deepEqual(treeGroups(rows, new Set(["2026-07"])).visible, [rows[3]]);
  assert.equal(treeSelection([], 19), undefined);
});

test("the history tree can select identical replies in one notice individually", () => {
  const first = { ...row(9, undefined, "reply"), workerId: WorkerId.from(2) };
  const second = { ...first, workerId: WorkerId.from(3) };
  assert.equal(treeSelection([first, second, row(8)], 9, second.workerId), second);
});

test("Tree pagination retains filters and replaces the previous cursor", () => {
  const page: TreePage = { conversationId: 1, older: true, newer: true, rows: [row(25), row(17)] };
  const filters = { mode: "user", date: "2026-07", query: "find" } as const;
  const older = pageQuery({ ...filters, around: 20 }, page, "older");
  assert.deepEqual(older, { ...filters, before: 17 });
  assert.deepEqual(pageQuery(older, page, "newer"), { ...filters, after: 25 });
});

test("mark editing only changes user annotations and accepts other messages, not activity", () => {
  const target = row(21);
  target.marks.push({ author: "router", text: "Separate", references: [1] });
  assert.equal(editMark(target).text, "");
  target.marks.push({ author: "user", text: "Mine", references: [2] });
  const draft = editMark(target);
  assert.equal(draft.text, "Mine");
  assert.deepEqual(toggleReference(draft, row(2)).references, []);
  assert.deepEqual(toggleReference(draft, row(3)).references, [2, 3]);
  assert.equal(toggleReference(draft, target), draft);
  assert.equal(toggleReference(draft, row(7, undefined, "tool")), draft);
  const full = {
    ...draft,
    references: Array.from({ length: MARK_REFERENCE_LIMIT }, (_, i) => i + 1),
  };
  assert.equal(toggleReference(full, row(50)), full);
  assert.equal(toggleReference(full, row(1)).references.length, MARK_REFERENCE_LIMIT - 1);
  assert.deepEqual(target.marks[1]?.references, [2]);
});

test("a tree jump reveals exactly the selected background notice or tool without unsilencing other activity", () => {
  const items = reduceTranscript([
    {
      id: 5,
      kind: "eevee.task-notification",
      conversationId: 1,
      model: [{ role: "user", content: "Done" }],
      data: { taskId: "task-1", command: "npm test", status: "completed", exitCode: 0 },
    },
    {
      id: 6,
      kind: "pi.assistant",
      conversationId: 1,
      model: [
        {
          role: "assistant",
          content: [
            { type: "toolCall", id: "call-1", name: "end_turn", arguments: {} },
            { type: "toolCall", id: "call-2", name: "read", arguments: {} },
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(silenceBackgroundCoordination(items), []);
  const task = treeFocus(row(5, undefined, "task"), 1);
  const tool = treeFocus({ ...row(6, undefined, "tool"), toolCallId: "call-1" }, 1);
  const notice = silenceBackgroundCoordination(items, undefined, task.key);
  assert.equal(focusRowKey(notice, task.key), task.key);
  assert.equal(notice.length, 1);
  const revealed = silenceBackgroundCoordination(items, undefined, tool.key);
  assert.ok(focusRowKey(revealed, tool.key));
  assert.equal(revealed.length, 1);
  assert.ok(revealed[0]?.kind === "worked" && revealed[0].steps.length === 1);
  assert.equal(treeFocus({ ...row(9), questionId: QuestionId.from(3) }, 1).key, "question:q-3");
});

test("previews drop Markdown syntax from messages but keep commands verbatim", () => {
  assert.equal(
    treePreview({ source: "assistant", preview: "**RSS** is done, see [feed](eevee:t-1)." }),
    "RSS is done, see feed.",
  );
  assert.equal(
    treePreview({
      source: "assistant",
      preview:
        "Two paths.\n\n| Format | State |\n| --- | :-: |\n| CSV | slow |\n\n---\n\n### Next\n\n- Fix CSV\n- [ ] Add tests\n\nSee [csv.ts](eevee:file/src/c…",
    }),
    "Two paths. Format State CSV slow Next: Fix CSV · Add tests See csv.ts…",
  );
  assert.equal(
    treePreview({ source: "assistant", preview: "…### Next\n1. Fix CSV\n| --- | -…" }),
    "…Next · Fix CSV",
  );
  assert.equal(
    treePreview({ source: "assistant", preview: "See [csv.ts, lines…" }),
    "See csv.ts, lines…",
  );
  assert.equal(treePreview({ source: "tool", preview: "ls *.ts | wc -l" }), "ls *.ts | wc -l");
});
