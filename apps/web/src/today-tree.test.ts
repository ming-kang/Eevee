import assert from "node:assert/strict";
import test from "node:test";
import type { TodayNode } from "@eevee/protocol";
import {
  localTodayDate,
  openTodoCount,
  todayMentions,
  todayRows,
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
