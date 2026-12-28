import assert from "node:assert/strict";
import test from "node:test";
import { moveUp, workspaceEdits, workspaceRows } from "./project-workspaces.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

test("editing a folder requires choosing whether links should follow; reordering never changes the chosen identities", () => {
  const rows = workspaceRows(roots("/one", "/two"));
  const [a, b] = rows;
  assert.ok(a && b);
  const changed = { ...a, value: " /new " };
  assert.equal(
    workspaceEdits([changed, b]).issues["workspace-0"],
    "Choose whether existing links should follow this folder.",
  );
  const moved = moveUp([{ ...changed, choice: "move" }, b], 1);
  assert.deepEqual(workspaceEdits(moved), {
    issues: {},
    roots: [
      { key: "ws-2", path: "/two" },
      { key: "ws-1", path: "/new" },
    ],
  });
  assert.deepEqual(workspaceEdits([{ ...changed, choice: "replace" }, b]).roots, [
    { path: "/new" },
    { key: "ws-2", path: "/two" },
  ]);
  assert.deepEqual(workspaceEdits([b, { id: 2, value: a.value }]).roots, [
    { key: "ws-2", path: "/two" },
    { path: "/one" },
  ]);
});

test("blanking an existing folder does not remove it silently, new empty rows are ignored", () => {
  const rows = workspaceRows(roots("/one"));
  const [a] = rows;
  assert.ok(a);
  assert.ok(
    workspaceEdits([
      { ...a, value: " " },
      { id: 1, value: "/two" },
    ]).issues["workspace-0"],
  );
  assert.deepEqual(workspaceEdits([a, { id: 1, value: " " }]).roots, [
    { key: "ws-1", path: "/one" },
  ]);
  assert.ok(workspaceEdits([a, { id: 1, value: "/one " }]).issues["workspace-1"]);
});
