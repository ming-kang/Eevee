import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ancestorDirs,
  buildFileTree,
  buildGitChangedTree,
  collectDirtyFolders,
  compactFileTree,
  type DirectorySnapshot,
  filterFileTree,
  flattenChangedWorkspaceTree,
  flattenLazyWorkspaceTree,
  parseUnifiedDiff,
  splitFilePath,
  treeDirKey,
} from "./file-tree.ts";

test("sorts folders first and files second, ignoring case at each depth", () => {
  const paths = ["Beta\\Alpha.txt", "z.txt", "a.txt", "apple/Nested/test.ts", "Beta/a.txt"];
  const nodes = buildFileTree(paths.map((path) => ({ path })));
  assert.deepEqual(
    nodes.map(({ kind, name }) => [kind, name]),
    [
      ["folder", "apple"],
      ["folder", "Beta"],
      ["file", "a.txt"],
      ["file", "z.txt"],
    ],
  );
  const beta = nodes[1];
  assert.ok(beta?.kind === "folder");
  assert.deepEqual(
    beta.children.map(({ path }) => path),
    ["Beta/a.txt", "Beta/Alpha.txt"],
  );
  const apple = nodes[0];
  assert.ok(apple?.kind === "folder");
  assert.deepEqual(apple.children, [
    {
      kind: "folder",
      name: "Nested",
      path: "apple/Nested",
      children: [
        { kind: "file", name: "test.ts", path: "apple/Nested/test.ts", file: { path: paths[3] } },
      ],
    },
  ]);
});

test("normalizes display paths without changing the file opened by the explorer", () => {
  const windows = { path: "app\\src/file.ts", value: 1 };
  const [app] = buildFileTree([windows, { path: "app/src/file.ts", value: 2 }]);
  assert.ok(app?.kind === "folder");
  const [src] = app.children;
  assert.ok(src?.kind === "folder");
  assert.equal(src.children.length, 1);
  const [file] = src.children;
  assert.ok(file?.kind === "file");
  assert.equal(file.file, windows);
  assert.deepEqual(splitFilePath(windows.path), { name: "file.ts", directory: "app/src" });
  assert.deepEqual(splitFilePath("root.ts"), { name: "root.ts", directory: "" });
});

test("ignores non-relative paths and directory-only entries", () => {
  assert.deepEqual(
    buildFileTree(
      [
        "",
        "/root.txt",
        "C:\\root.txt",
        "\\\\server\\root.txt",
        "../root.txt",
        "dir/",
        "dir/./file",
      ].map((path) => ({ path })),
    ),
    [],
  );
});

test("collectDirtyFolders marks ancestor folders and root", () => {
  const dirty = collectDirtyFolders(["src/components/button.tsx", "README.md"]);
  assert.deepEqual([...dirty].sort(), ["", "src", "src/components"]);
  assert.deepEqual([...collectDirtyFolders([])], []);
});

test("filterFileTree keeps only matching files and their ancestor folders", () => {
  const tree = buildFileTree([
    { path: "src/a.ts", changed: true },
    { path: "src/b.ts", changed: false },
    { path: "docs/readme.md", changed: false },
  ]);
  const filtered = filterFileTree(tree, (item) => item.changed);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.kind, "folder");
  assert.equal(filtered[0]?.path, "src");
  assert.deepEqual(filtered[0]?.kind === "folder" ? filtered[0].children.map((c) => c.path) : [], [
    "src/a.ts",
  ]);
});

test("parseUnifiedDiff tracks old and new line numbers across hunks", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "index 111..222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -2,3 +2,4 @@ export function demo() {",
    " const keep = 1;",
    "-const oldVal = 2;",
    "+const newVal = 3;",
    "+const extra = 4;",
    " return keep;",
    "",
  ].join("\n");

  assert.deepEqual(parseUnifiedDiff(diff), [
    { kind: "hunk", text: "@@ -2,3 +2,4 @@ export function demo() {" },
    { kind: "ctx", text: "const keep = 1;", oldLine: 2, newLine: 2 },
    { kind: "del", text: "const oldVal = 2;", oldLine: 3 },
    { kind: "add", text: "const newVal = 3;", newLine: 3 },
    { kind: "add", text: "const extra = 4;", newLine: 4 },
    { kind: "ctx", text: "return keep;", oldLine: 4, newLine: 5 },
  ]);
});

test("compactFileTree merges single-child folder chains and buildGitChangedTree includes all statuses", () => {
  const changed = buildGitChangedTree(
    0,
    "repo",
    [
      { relPath: "packages/engine/src/workspace-files.ts", status: "M" },
      { relPath: "packages/engine/src/runtime.ts", status: "A" },
      { relPath: "docs/old.md", status: "D" },
    ],
    false,
  );
  assert.deepEqual(
    changed.map((n) => [n.kind, n.name, n.path]),
    [
      ["folder", "docs", "docs"],
      ["folder", "packages/engine/src", "packages/engine/src"],
    ],
  );
  const srcFolder = changed[1];
  assert.ok(srcFolder?.kind === "folder");
  assert.deepEqual(
    srcFolder.children.map((c) => (c.kind === "file" ? [c.name, c.file.mimeType] : [])),
    [
      ["runtime.ts", "text/typescript"],
      ["workspace-files.ts", "text/typescript"],
    ],
  );
  assert.deepEqual(ancestorDirs("packages/engine/src/workspace-files.ts"), [
    "packages",
    "packages/engine",
    "packages/engine/src",
  ]);

  const rawTree = buildFileTree([{ path: "a/b/c/leaf.txt" }]);
  const compacted = compactFileTree(rawTree);
  assert.equal(compacted.length, 1);
  assert.equal(compacted[0]?.kind, "folder");
  assert.equal(compacted[0]?.name, "a/b/c");
  assert.equal(compacted[0]?.path, "a/b/c");
});

test("flattenLazyWorkspaceTree compacts loaded single-child chains and flattenChangedWorkspaceTree respects collapse", () => {
  const cache = new Map<string, DirectorySnapshot>([
    [
      treeDirKey(0, ""),
      {
        status: "loaded",
        truncated: false,
        total: 1,
        entries: [{ kind: "folder", workspace: 0, path: "packages", name: "packages" }],
      },
    ],
    [
      treeDirKey(0, "packages"),
      {
        status: "loaded",
        truncated: false,
        total: 1,
        entries: [{ kind: "folder", workspace: 0, path: "packages/core", name: "core" }],
      },
    ],
    [
      treeDirKey(0, "packages/core"),
      {
        status: "loaded",
        truncated: false,
        total: 1,
        entries: [
          {
            kind: "file",
            workspace: 0,
            path: "packages/core/index.ts",
            name: "index.ts",
            dir: "packages/core",
            label: "packages/core/index.ts",
            mimeType: "text/typescript",
            size: 10,
          },
        ],
      },
    ],
  ]);

  const rows = flattenLazyWorkspaceTree({
    workspace: 0,
    directory: "/repo",
    rootName: "repo",
    dirCache: cache,
    expandedDirs: new Set([treeDirKey(0, ""), treeDirKey(0, "packages/core")]),
  });
  assert.deepEqual(
    rows.map((r) => [r.kind, r.kind === "notice" ? r.kindNotice : r.name, r.depth]),
    [
      ["root", "repo", 0],
      ["folder", "packages/core", 1],
      ["file", "index.ts", 2],
    ],
  );

  const changedNodes = buildGitChangedTree(
    0,
    "repo",
    [{ relPath: "src/a/b.ts", status: "M" }],
    false,
  );
  const changedRows = flattenChangedWorkspaceTree({
    workspace: 0,
    directory: "/repo",
    rootName: "repo",
    nodes: changedNodes,
    collapsedDirs: new Set(),
    git: {
      isGitRepo: true,
      statusByPath: new Map([["src/a/b.ts", "M"]]),
      dirtyFolders: collectDirtyFolders(["src/a/b.ts"]),
      entries: [{ relPath: "src/a/b.ts", status: "M" }],
    },
  });
  assert.deepEqual(
    changedRows.map((r) => [r.kind, r.kind === "notice" ? r.kindNotice : r.name, r.depth]),
    [
      ["root", "repo", 0],
      ["folder", "src/a", 1],
      ["file", "b.ts", 2],
    ],
  );
});
