import assert from "node:assert/strict";
import test from "node:test";
import type { TodayNode } from "@eevee/protocol";
import {
  earlierTodayDates,
  formatDay,
  indentPlacement,
  localTodayDate,
  openTodoCount,
  outdentPlacement,
  todayMentions,
  todayPath,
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

test("counts open to-dos and formats the local date", () => {
  assert.equal(openTodoCount(nodes), 2);
  assert.equal(localTodayDate(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("finds ticket mentions once each", () => {
  assert.deepEqual(todayMentions("@tk-0a1b2c3d and @tk-0a1b2c3d with @tk-zzzzzzzz9"), [
    "tk-0a1b2c3d",
  ]);
  assert.deepEqual(todayMentions("no mentions"), []);
});

test("adopts outside edits unless the line has unsaved changes", () => {
  assert.equal(todayTextConflict("a", "a", "a"), "same");
  assert.equal(todayTextConflict("a", "a", "b"), "adopt");
  assert.equal(todayTextConflict("a", "b", "b"), "adopt");
  assert.equal(todayTextConflict("a", "mine", "theirs"), "conflict");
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
  assert.deepEqual(
    todayPath(nodes, "n-cccccccc").map((node) => node.id),
    ["n-aaaaaaaa", "n-bbbbbbbb", "n-cccccccc"],
  );
});

test("indent nests a line under its previous sibling and outdent lifts it after its parent", () => {
  assert.deepEqual(indentPlacement(nodes, "n-dddddddd"), {
    parentId: "n-aaaaaaaa",
    after: "n-bbbbbbbb",
  });
  assert.equal(indentPlacement(nodes, "n-aaaaaaaa"), undefined);
  assert.deepEqual(indentPlacement(nodes, "n-bbbbbbbb"), undefined);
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
  assert.equal(formatDay("2026-12-12", "en", { today: "2026-12-13" }), "Dec 12");
  assert.equal(formatDay("2025-12-12", "en", { today: "2026-12-13" }), "Dec 12, 2025");
  assert.equal(
    formatDay("2026-12-12", "zh-CN", { today: "2026-12-13", weekday: true }),
    "12月12日周六",
  );
});
