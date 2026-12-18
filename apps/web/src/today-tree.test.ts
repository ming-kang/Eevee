import assert from "node:assert/strict";
import test from "node:test";
import { NodeId, TicketId, type TodayNode } from "@eevee/protocol";
import {
  earlierTodayDates,
  formatDay,
  indentPlacement,
  linkedTodayParts,
  nextLine,
  nextTodayTodo,
  outdentPlacement,
  todayRows,
  todaySubtreeRows,
  todayTextConflict,
} from "./today-tree.ts";

const nodes: TodayNode[] = [
  { id: NodeId.from(1), text: "Plan" },
  { id: NodeId.from(2), parentId: NodeId.from(1), text: "Draft", todo: "todo" },
  { id: NodeId.from(3), parentId: NodeId.from(2), text: "Outline", todo: "done" },
  { id: NodeId.from(4), text: "Ship", todo: "todo" },
];

test("lists Today nodes depth first with their depth and child count", () => {
  assert.deepEqual(
    todayRows(nodes).map(({ node, depth, childCount }) => [node.id, depth, childCount]),
    [
      [NodeId.from(1), 0, 1],
      [NodeId.from(2), 1, 1],
      [NodeId.from(3), 2, 0],
      [NodeId.from(4), 0, 0],
    ],
  );
});

test("hides the children of a folded node", () => {
  const folded = nodes.map((node) =>
    node.id === NodeId.from(2) ? { ...node, folded: true } : node,
  );
  assert.deepEqual(
    todayRows(folded).map(({ node }) => node.id),
    [NodeId.from(1), NodeId.from(2), NodeId.from(4)],
  );
});

test("inline ticket links preserve surrounding text and repeated mentions; stale IDs remain editable", () => {
  const ticket = { id: TicketId.from(1) };
  assert.deepEqual(linkedTodayParts("见@t-1 和 @t-1!", [ticket]), [
    { offset: 0, text: "见" },
    { offset: 1, text: "@t-1", ticket },
    { offset: 5, text: " 和 " },
    { offset: 8, text: "@t-1", ticket },
    { offset: 12, text: "!" },
  ]);
  assert.equal(linkedTodayParts("@t-2 @t-19 @t-1x @t-1_ @t-1- @t-01", [ticket]), undefined);
});

test("adopts outside edits unless the line has unsaved changes", () => {
  const cases: [string, string, string, string][] = [
    ["a", "a", "a", "same"],
    ["a", "a", "b", "adopt"],
    ["a", "b", "b", "adopt"],
    ["a", "mine", "theirs", "conflict"],
  ];
  for (const [base, mine, theirs, expected] of cases)
    assert.equal(todayTextConflict(base, mine, theirs), expected);
});

test("focus shows a node's subtree with depths relative to it, even when it is folded", () => {
  const folded = nodes.map((node) =>
    node.id === NodeId.from(1) ? { ...node, folded: true } : node,
  );
  assert.deepEqual(
    todaySubtreeRows(folded, NodeId.from(1)).map(({ node, depth }) => [node.id, depth]),
    [
      [NodeId.from(2), 0],
      [NodeId.from(3), 1],
    ],
  );
  assert.deepEqual(todaySubtreeRows(nodes, NodeId.from(4)), []);
  assert.deepEqual(todaySubtreeRows(nodes, NodeId.from(99999999)), []);
});

test("indent nests a line under its previous sibling and outdent lifts it after its parent", () => {
  assert.deepEqual(indentPlacement(nodes, NodeId.from(4)), {
    parentId: NodeId.from(1),
    after: NodeId.from(2),
  });
  assert.deepEqual(outdentPlacement(nodes, NodeId.from(3)), {
    parentId: NodeId.from(1),
    after: NodeId.from(2),
  });
  assert.deepEqual(outdentPlacement(nodes, NodeId.from(2)), {
    parentId: null,
    after: NodeId.from(1),
  });
  assert.equal(outdentPlacement(nodes, NodeId.from(1)), undefined);
});

test("earlier days list non-empty pages before the shown date, newest first", () => {
  const pages = [
    { date: "2026-12-09", nodeCount: 2 },
    { date: "2026-12-11", nodeCount: 1 },
    { date: "2026-12-10", nodeCount: 0 },
    { date: "2026-12-08", nodeCount: 4 },
  ];
  assert.deepEqual(earlierTodayDates(pages, "2026-12-11"), ["2026-12-09", "2026-12-08"]);
  assert.deepEqual(earlierTodayDates(pages, "2026-12-08"), []);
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
  const node: TodayNode = {
    id: NodeId.from(5),
    parentId: NodeId.from(1),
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
    insert: { text: "", parentId: node.parentId, after: NodeId.from(2), todo: "todo" },
  });
  assert.equal(nextLine(outline, { ...node, text: "" }, 0, 0), undefined);
});

test("nextTodayTodo cycles plain, to-do and done", () => {
  assert.equal(nextTodayTodo(undefined), "todo");
  assert.equal(nextTodayTodo("todo"), "done");
  assert.equal(nextTodayTodo("done"), null);
});
