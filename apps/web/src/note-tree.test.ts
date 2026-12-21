import assert from "node:assert/strict";
import test from "node:test";
import { NoteId, TicketId } from "@eevee/protocol";
import type { EditableNode } from "./note-editor.ts";
import {
  formatDay,
  indentPlacement,
  linkedNoteParts,
  messageNote,
  nextLine,
  nextNoteTodo,
  noteExcerpt,
  notePath,
  noteRows,
  noteSubtreeRows,
  noteTextConflict,
  noteTitle,
  outdentPlacement,
} from "./note-tree.ts";

const nodes: EditableNode[] = [
  { id: NoteId.from(1), text: "Plan" },
  { id: NoteId.from(2), parentId: NoteId.from(1), text: "Draft", todo: "todo" },
  { id: NoteId.from(3), parentId: NoteId.from(2), text: "Outline", todo: "done" },
  { id: NoteId.from(4), text: "Ship", todo: "todo" },
];

test("lists notes depth first with their depth and child count", () => {
  assert.deepEqual(
    noteRows(nodes).map(({ node, depth, childCount }) => [node.id, depth, childCount]),
    [
      [NoteId.from(1), 0, 1],
      [NoteId.from(2), 1, 1],
      [NoteId.from(3), 2, 0],
      [NoteId.from(4), 0, 0],
    ],
  );
});

test("a message link identifies the original response; a copy preserves its exact Markdown", () => {
  const message = { entryId: 47, text: "## Title\n\n```js\nlet x = 1;\n```\n" };
  assert.equal(messageNote(message, "link"), "[Title](eevee:m-47)");
  assert.equal(
    messageNote({ entryId: 5, text: "[v1] 改动\n正文" }, "link"),
    "[\\[v1\\] 改动](eevee:m-5)",
  );
  assert.equal(messageNote(message, "copy"), message.text);
});

test("note labels use one readable Markdown line and do not split Unicode", () => {
  assert.equal(noteTitle("\n  ## See [plan](eevee:n-5) **now**\r\nbody"), "See plan now");
  assert.equal(noteTitle("🪴".repeat(300)), `${"🪴".repeat(72)}…`);
  assert.equal(noteTitle("   "), "");
});

test("hides the children of a folded node", () => {
  const folded = nodes.map((node) =>
    node.id === NoteId.from(2) ? { ...node, folded: true } : node,
  );
  assert.deepEqual(
    noteRows(folded).map(({ node }) => node.id),
    [NoteId.from(1), NoteId.from(2), NoteId.from(4)],
  );
});

test("inline ticket links preserve surrounding text and repeated mentions; stale IDs remain editable", () => {
  const ticket = { id: TicketId.from(1) };
  assert.deepEqual(linkedNoteParts("见@t-1 和 @t-1!", [ticket]), [
    { offset: 0, text: "见" },
    { offset: 1, text: "@t-1", ticket },
    { offset: 5, text: " 和 " },
    { offset: 8, text: "@t-1", ticket },
    { offset: 12, text: "!" },
  ]);
  assert.equal(linkedNoteParts("@t-2 @t-19 @t-1x @t-1_ @t-1- @t-01", [ticket]), undefined);
});

test("adopts outside edits unless the line has unsaved changes", () => {
  const cases: [string, string, string, string][] = [
    ["a", "a", "a", "same"],
    ["a", "a", "b", "adopt"],
    ["a", "b", "b", "adopt"],
    ["a", "mine", "theirs", "conflict"],
  ];
  for (const [base, mine, theirs, expected] of cases)
    assert.equal(noteTextConflict(base, mine, theirs), expected);
});

test("focus shows a node's subtree with depths relative to it, even when it is folded", () => {
  const folded = nodes.map((node) =>
    node.id === NoteId.from(1) ? { ...node, folded: true } : node,
  );
  assert.deepEqual(
    noteSubtreeRows(folded, NoteId.from(1)).map(({ node, depth }) => [node.id, depth]),
    [
      [NoteId.from(2), 0],
      [NoteId.from(3), 1],
    ],
  );
  assert.deepEqual(noteSubtreeRows(nodes, NoteId.from(4)), []);
  assert.deepEqual(noteSubtreeRows(nodes, NoteId.from(99999999)), []);
});

test("indent nests a line under its previous sibling and outdent lifts it after its parent", () => {
  assert.deepEqual(indentPlacement(nodes, NoteId.from(4)), {
    parentId: NoteId.from(1),
    after: NoteId.from(2),
  });
  assert.deepEqual(outdentPlacement(nodes, NoteId.from(3)), {
    parentId: NoteId.from(1),
    after: NoteId.from(2),
  });
  assert.deepEqual(outdentPlacement(nodes, NoteId.from(2)), {
    parentId: null,
    after: NoteId.from(1),
  });
  assert.equal(outdentPlacement(nodes, NoteId.from(1)), undefined);
});

test("formats day labels without the year unless it differs from today", () => {
  const cases: [string, "en" | "zh-CN", Parameters<typeof formatDay>[2], string][] = [
    ["2026-12-12", "en", { today: "2026-12-13" }, "Dec 12"],
    ["2025-12-12", "en", { today: "2026-12-13" }, "Dec 12, 2025"],
    ["2026-12-12", "zh-CN", { today: "2026-12-13", weekday: true }, "12月12日周六"],
  ];
  for (const [date, locale, options, expected] of cases)
    assert.equal(formatDay(date, locale, options), expected);
});

test("Enter splits a line at the selection and keeps the sibling level and to-do style", () => {
  const node: EditableNode = {
    id: NoteId.from(5),
    parentId: NoteId.from(1),
    text: "Build and ship",
    todo: "done",
  };
  const outline = [...nodes, node];
  assert.deepEqual(nextLine(outline, node, 5, 10), {
    before: "Build",
    insert: { text: "ship", parentId: node.parentId, after: node.id, todo: "todo" },
  });
  assert.deepEqual(nextLine(outline, node, 0, 0), {
    before: "Build and ship",
    insert: { text: "", parentId: node.parentId, after: NoteId.from(2), todo: "todo" },
  });
  assert.equal(nextLine(outline, { ...node, text: "" }, 0, 0), undefined);
});

test("nextNoteTodo cycles plain, to-do and done", () => {
  assert.equal(nextNoteTodo(undefined), "todo");
  assert.equal(nextNoteTodo("todo"), "done");
  assert.equal(nextNoteTodo("done"), null);
});
test("excerpts include folded descendants but no ancestor or sibling and preserve leaf Markdown", () => {
  const text = "# Plan\n- not a node\n  - still text\n";
  const folded = nodes.map((node) => ({
    ...node,
    folded: true,
    text: node.id === NoteId.from(3) ? text : node.text,
  }));
  assert.equal(noteExcerpt(folded, NoteId.from(3)), text);
  assert.equal(
    noteExcerpt(folded, NoteId.from(2)),
    "Draft\n- # Plan\n  - not a node\n    - still text\n  ",
  );
  assert.equal(noteExcerpt(nodes, NoteId.from(1)), "Plan\n- Draft\n  - Outline");
  assert.deepEqual(notePath(folded, NoteId.from(3)), folded.slice(0, 3));
  assert.equal(noteSubtreeRows(folded, NoteId.from(2))[0]?.node.text, text);
});
