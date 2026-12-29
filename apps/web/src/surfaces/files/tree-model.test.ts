import assert from "node:assert/strict";
import test from "node:test";
import type { Workspace, WorkspaceGitStatus, WorkspaceTreeSnapshot } from "@eevee/protocol";
import {
  absolutePath,
  buildIndex,
  fileMatches,
  parents,
  rootLabels,
  visibleRows,
} from "./tree-model.ts";

const roots: Workspace[] = [
  { key: "ws-a", path: "C:\\Projects\\source", binding: 1 },
  { key: "ws-b", path: "/repo/source", binding: 2 },
];
const snapshots: WorkspaceTreeSnapshot[] = [
  {
    workspace: "ws-a",
    rootName: "source",
    paths: [
      "app/nested/README.md",
      "README.md",
      "empty/",
      "app/README-2.md",
      "app/v12.ts",
      "app/v2.ts",
    ],
    truncated: false,
    total: 6,
    hidden: ["dist"],
  },
  {
    workspace: "ws-b",
    rootName: "source",
    paths: ["README.md"],
    truncated: true,
    total: 2,
    hidden: [],
  },
];
const git: WorkspaceGitStatus[] = [
  {
    workspace: "ws-a",
    isGitRepo: true,
    entries: [
      { relPath: "README.md", status: "M" },
      { relPath: "removed/old.md", status: "D" },
      { relPath: "app/new.ts", status: "U" },
    ],
  },
];
test("Tree scopes keep same-named roots distinct and expand by workspace and full path", () => {
  const index = buildIndex(roots, snapshots, git);
  assert.equal(rootLabels(roots).get("ws-b"), "/repo/source");
  assert.deepEqual(
    visibleRows(index, undefined, new Set(), false).map((row) => row.id),
    ["ws-a/", "ws-b/"],
  );
  const open = new Set(parents({ workspace: "ws-a", path: "app/nested/README.md" }));
  const shown = visibleRows(index, "ws-a", open, false);
  assert.deepEqual(
    shown.map((row) => row.name),
    [
      "app",
      "nested",
      "README.md",
      "new.ts",
      "README-2.md",
      "v2.ts",
      "v12.ts",
      "empty",
      "removed",
      "README.md",
    ],
  );
  assert.equal(shown[2]?.depth, 2);
  assert.equal(index.rows.get("ws-a/empty")?.directory, true);
  assert.equal(index.rows.get("ws-a/dist"), undefined);
  assert.equal(
    visibleRows(index, undefined, open, false).filter((row) => row.workspace === "ws-b").length,
    1,
  );
});
test("Changed mode includes deleted and untracked paths, but only their ancestors", () => {
  const index = buildIndex(roots, snapshots, git);
  const shown = visibleRows(index, "ws-a", new Set(index.rows.keys()), true);
  assert.deepEqual(
    shown.map((row) => row.path),
    ["app", "app/new.ts", "removed", "removed/old.md", "README.md"],
  );
  assert.equal(shown[3]?.status, "D");
  assert.equal(index.changes.length, 3);
  assert.equal(fileMatches(index, "ws-b", true, "README").length, 0);
});
test("Search normalizes separators and case, ranks exact names, merges remote hits without duplicates", () => {
  const index = buildIndex(roots, snapshots, git);
  assert.equal(fileMatches(index, "ws-a", false, "NESTED\\ReADme")[0]?.name, "README.md");
  assert.equal(fileMatches(index, "ws-a", false, "README.MD").length, 2);
  assert.equal(fileMatches(index, "ws-a", false, "V12")[0]?.name, "v12.ts");
  const remote = {
    workspace: "ws-b" as const,
    path: "extra.txt",
    name: "extra.txt",
    size: 10,
    mimeType: "text/plain",
    label: "source/extra.txt",
    dir: "source",
  };
  assert.equal(fileMatches(index, undefined, false, "extra", [remote, remote]).length, 1);
  assert.equal(absolutePath("C:\\repo\\", "a/b"), "C:\\repo\\a\\b");
  assert.equal(absolutePath("/repo/", "a/b"), "/repo/a/b");
});
