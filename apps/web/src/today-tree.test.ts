import assert from "node:assert/strict";
import test from "node:test";
import type { TodayNode } from "@eevee/protocol";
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
  { id: "n-aaaaaaaa", text: "Plan" },
  { id: "n-bbbbbbbb", parentId: "n-aaaaaaaa", text: "Draft", todo: "todo" },
  { id: "n-cccccccc", parentId: "n-bbbbbbbb", text: "Outline", todo: "done" },
  { id: "n-dddddddd", text: "Ship", todo: "todo" },
];

test("lists Today nodes depth first with their depth and child count", () => {
  assert.deepEqual(
    todayRows(nodes).map(({ node, depth, childCount }) => [node.id, depth, childCount]),
    [
      ["n-aaaaaaaa", 0, 1],
      ["n-bbbbbbbb", 1, 1],
      ["n-cccccccc", 2, 0],
      ["n-dddddddd", 0, 0],
    ],
  );
});

test("hides the children of a folded node", () => {
  const folded = nodes.map((node) => (node.id === "n-bbbbbbbb" ? { ...node, folded: true } : node));
  assert.deepEqual(
    todayRows(folded).map(({ node }) => node.id),
    ["n-aaaaaaaa", "n-bbbbbbbb", "n-dddddddd"],
  );
});

test("inline ticket links preserve surrounding text and repeated mentions; stale IDs remain editable", () => {
  const ticket = { id: "tk-0a1b2c3d" };
  assert.deepEqual(linkedTodayParts("见@tk-0a1b2c3d 和 @tk-0a1b2c3d!", [ticket]), [
    { offset: 0, text: "见" },
    { offset: 1, text: "@tk-0a1b2c3d", ticket },
    { offset: 13, text: " 和 " },
    { offset: 16, text: "@tk-0a1b2c3d", ticket },
    { offset: 28, text: "!" },
  ]);
  assert.equal(linkedTodayParts("@tk-ffffffff @tk-0a1b2c3d9", [ticket]), undefined);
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
  const folded = nodes.map((node) => (node.id === "n-aaaaaaaa" ? { ...node, folded: true } : node));
  assert.deepEqual(
    todaySubtreeRows(folded, "n-aaaaaaaa").map(({ node, depth }) => [node.id, depth]),
    [
      ["n-bbbbbbbb", 0],
      ["n-cccccccc", 1],
    ],
  );
  assert.deepEqual(todaySubtreeRows(nodes, "n-dddddddd"), []);
  assert.deepEqual(todaySubtreeRows(nodes, "n-99999999"), []);
});

test("indent nests a line under its previous sibling and outdent lifts it after its parent", () => {
  assert.deepEqual(indentPlacement(nodes, "n-dddddddd"), {
    parentId: "n-aaaaaaaa",
    after: "n-bbbbbbbb",
  });
  assert.deepEqual(outdentPlacement(nodes, "n-cccccccc"), {
    parentId: "n-aaaaaaaa",
    after: "n-bbbbbbbb",
  });
  assert.deepEqual(outdentPlacement(nodes, "n-bbbbbbbb"), { parentId: null, after: "n-aaaaaaaa" });
  assert.equal(outdentPlacement(nodes, "n-aaaaaaaa"), undefined);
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
    id: "n-eeeeeeee",
    parentId: "n-aaaaaaaa",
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
    insert: { text: "", parentId: node.parentId, after: "n-bbbbbbbb", todo: "todo" },
  });
  assert.equal(nextLine(outline, { ...node, text: "" }, 0, 0), undefined);
});

test("nextTodayTodo cycles plain, to-do and done", () => {
  assert.equal(nextTodayTodo(undefined), "todo");
  assert.equal(nextTodayTodo("todo"), "done");
  assert.equal(nextTodayTodo("done"), null);
});
