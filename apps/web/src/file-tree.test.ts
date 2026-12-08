import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildFileTree,
  collectDirtyFolders,
  filterFileTree,
  parseUnifiedDiff,
  splitFilePath,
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
