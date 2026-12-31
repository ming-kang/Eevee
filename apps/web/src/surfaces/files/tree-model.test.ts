import assert from "node:assert/strict";
import test from "node:test";
import type { Workspace, WorkspaceGitStatus, WorkspaceTreeSnapshot } from "@eevee/protocol";
import { absolutePath, buildIndex, fileMatches, parents, visibleRows } from "./tree-model.ts";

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
  assert.equal(index.rows.get("ws-b/")?.name, "repo/source");
  assert.equal(index.rows.get("ws-a/")?.name, "Projects/source");
  assert.equal(index.rows.get("ws-b/README.md")?.label, "repo/source/README.md");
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
test("project work root is browsable with zero external roots and labeled without its raw key", () => {
  const work = { key: "work", path: "/state/work", binding: 1 } as const;
  const workSnapshots: WorkspaceTreeSnapshot[] = [
    {
      workspace: "work",
      rootName: "work",
      paths: ["notes/todo.md", "index.ts"],
      truncated: false,
      total: 2,
      hidden: [],
    },
  ];
  const alone = buildIndex([work], workSnapshots, [], undefined, undefined, "项目文件");
  assert.deepEqual(
    visibleRows(alone, undefined, new Set(), false).map((row) => row.id),
    ["work/"],
  );
  const open = new Set(parents({ workspace: "work", path: "notes/todo.md" }));
  const expanded = visibleRows(alone, "work", open, false);
  assert.deepEqual(
    expanded.map((row) => row.name),
    ["notes", "todo.md", "index.ts"],
  );
  assert.equal(alone.rows.get("work/")?.name, "项目文件");
  assert.equal(fileMatches(alone, undefined, false, "todo")[0]?.workspace, "work");

  const mixed = buildIndex(
    [...roots, work],
    [...snapshots, ...workSnapshots],
    git,
    undefined,
    undefined,
    "项目文件",
  );
  assert.equal(mixed.rows.get("work/notes/todo.md")?.label, "项目文件/notes/todo.md");
  assert.ok(!mixed.changes.some((row) => row.workspace === "work"));
  assert.equal(fileMatches(mixed, "work", false, "todo").length, 1);
});

test("Root labels retain drive letters when the entire directory suffix matches", () => {
  const index = buildIndex(
    [...roots, { key: "ws-c", path: "D:\\Projects\\source", binding: 3 }],
    [],
    [],
  );
  assert.deepEqual(
    index.children.get("")?.map((row) => row.name),
    ["C:/Projects/source", "repo/source", "D:/Projects/source"],
  );
});
test("A filesystem root keeps its slash without duplicating separators", () => {
  const index = buildIndex(
    [
      { key: "ws-a", path: "/", binding: 1 },
      { key: "ws-b", path: "C:\\", binding: 2 },
    ],
    snapshots,
    [],
  );
  assert.equal(index.rows.get("ws-a/")?.name, "/");
  assert.equal(index.rows.get("ws-a/README.md")?.label, "/README.md");
  assert.equal(index.rows.get("ws-b/README.md")?.label, "C:/README.md");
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
  assert.deepEqual(
    fileMatches(index, undefined, false, "extra", [remote, remote]).map((row) => row.label),
    ["repo/source/extra.txt"],
  );
  const exact = { ...remote, name: "readme", path: "readme", label: "source/readme" };
  assert.equal(fileMatches(index, undefined, false, "readme", [exact])[0]?.id, "ws-b/readme");
  assert.equal(
    fileMatches(index, undefined, false, "Projects\\source\\README.md")[0]?.id,
    "ws-a/README.md",
  );
  assert.equal(fileMatches(index, "ws-a", false, "./app/v12.ts")[0]?.id, "ws-a/app/v12.ts");
  assert.equal(absolutePath("C:\\repo\\", "a/b"), "C:\\repo\\a\\b");
  assert.equal(absolutePath("/repo/", "a/b"), "/repo/a/b");
});
