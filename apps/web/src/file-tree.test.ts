import assert from "node:assert/strict";
import { test } from "node:test";
import {
  diffQuotePath,
  extractSelectedDiffLines,
  extractSelectedFileLines,
  parseUnifiedDiff,
} from "./document-quote.ts";
import {
  ancestorDirPaths,
  buildPierreTreeData,
  clearProjectTreeExpansion,
  collectAllAncestorDirPaths,
  type WorkspaceGitInfo,
} from "./file-tree.ts";

test("ancestorDirPaths and collectAllAncestorDirPaths produce canonical slash-terminated ancestor dirs", () => {
  assert.deepEqual(ancestorDirPaths("packages/engine/src/server.ts"), [
    "packages/",
    "packages/engine/",
    "packages/engine/src/",
  ]);
  assert.deepEqual(ancestorDirPaths("README.md"), []);
  assert.deepEqual(collectAllAncestorDirPaths(["src/a.ts", "src/nested/b.ts", "empty/"]).sort(), [
    "empty/",
    "src/",
    "src/nested/",
  ]);
});

test("buildPierreTreeData keeps single-workspace paths unprefixed and merges deleted git files", () => {
  const gitByWorkspace = new Map<number, WorkspaceGitInfo>([
    [
      0,
      {
        isGitRepo: true,
        statusByPath: new Map([
          ["src/app.ts", "M"],
          ["src/removed.ts", "D"],
        ]),
        entries: [
          { relPath: "src/app.ts", status: "M" },
          { relPath: "src/removed.ts", status: "D" },
        ],
      },
    ],
  ]);

  const data = buildPierreTreeData({
    snapshots: [
      {
        workspace: 0,
        rootName: "eevee",
        paths: ["README.md", "src/app.ts", "empty-dir/"],
        truncated: false,
        total: 3,
      },
    ],
    workspaceCount: 1,
    selectedWorkspace: -1,
    gitByWorkspace,
    changedOnly: false,
  });

  assert.deepEqual(data.paths, ["README.md", "src/app.ts", "empty-dir/", "src/removed.ts"]);
  assert.deepEqual(data.gitStatus, [
    { path: "src/app.ts", status: "modified" },
    { path: "src/removed.ts", status: "deleted" },
  ]);
  assert.deepEqual(data.rootDirs, []);
  assert.equal(data.toTreePath(0, "src/app.ts"), "src/app.ts");
  assert.equal(data.resolveFile("empty-dir/"), undefined);
  assert.deepEqual(data.resolveFile("src/app.ts"), {
    workspace: 0,
    path: "src/app.ts",
    name: "app.ts",
    dir: "src",
    label: "src/app.ts",
    mimeType: "text/typescript",
    size: 0,
  });
});

test("buildPierreTreeData disambiguates duplicate multi-workspace names and supports changedOnly", () => {
  const gitByWorkspace = new Map<number, WorkspaceGitInfo>([
    [
      0,
      {
        isGitRepo: true,
        statusByPath: new Map([["src/index.ts", "M"]]),
        entries: [{ relPath: "src/index.ts", status: "M" }],
      },
    ],
    [
      1,
      {
        isGitRepo: true,
        statusByPath: new Map([["src/new.ts", "U"]]),
        entries: [{ relPath: "src/new.ts", status: "U" }],
      },
    ],
  ]);

  const all = buildPierreTreeData({
    snapshots: [
      {
        workspace: 0,
        rootName: "app",
        paths: ["src/index.ts", "README.md"],
        truncated: false,
        total: 2,
      },
      { workspace: 1, rootName: "app", paths: ["src/new.ts"], truncated: false, total: 1 },
    ],
    workspaceCount: 2,
    selectedWorkspace: -1,
    gitByWorkspace,
    changedOnly: false,
  });

  assert.deepEqual(all.rootDirs, ["app/", "app (2)/"]);
  assert.deepEqual(all.paths, ["app/src/index.ts", "app/README.md", "app (2)/src/new.ts"]);
  assert.equal(all.toTreePath(1, "src/new.ts"), "app (2)/src/new.ts");
  assert.deepEqual(all.resolveFile("app (2)/src/new.ts"), {
    workspace: 1,
    path: "src/new.ts",
    name: "new.ts",
    dir: "app/src",
    label: "app/src/new.ts",
    mimeType: "text/typescript",
    size: 0,
  });

  const changed = buildPierreTreeData({
    snapshots: [
      {
        workspace: 0,
        rootName: "app",
        paths: ["src/index.ts", "README.md"],
        truncated: false,
        total: 2,
      },
      { workspace: 1, rootName: "app", paths: ["src/new.ts"], truncated: false, total: 1 },
    ],
    workspaceCount: 2,
    selectedWorkspace: -1,
    gitByWorkspace,
    changedOnly: true,
  });

  assert.deepEqual(changed.paths, ["app/src/index.ts", "app (2)/src/new.ts"]);
  assert.deepEqual(changed.gitStatus, [
    { path: "app/src/index.ts", status: "modified" },
    { path: "app (2)/src/new.ts", status: "untracked" },
  ]);
});

test("generated workspace names do not collide with natural names", () => {
  const data = buildPierreTreeData({
    snapshots: ["repo", "repo", "repo (2)"].map((rootName, workspace) => ({
      workspace,
      rootName,
      paths: ["README.md"],
      truncated: false,
      total: 1,
    })),
    workspaceCount: 3,
    selectedWorkspace: -1,
    gitByWorkspace: new Map(),
    changedOnly: false,
  });
  assert.deepEqual(data.rootDirs, ["repo/", "repo (3)/", "repo (2)/"]);
  assert.deepEqual(
    data.paths.map((path) => data.resolveFile(path)?.workspace),
    [0, 1, 2],
  );
});

test("diff quotes reject mixed sides and use the old path for a rename", () => {
  const diff = {
    relPath: "new.ts",
    prevRelPath: "old.ts",
    diff: "",
    oldContent: "old",
    newContent: "new",
  };
  assert.equal(
    extractSelectedDiffLines(diff, { start: 1, end: 1, side: "additions", endSide: "deletions" }),
    undefined,
  );
  assert.equal(diffQuotePath(diff, { start: 1, end: 1, side: "deletions" }), "old.ts");
});

test("parseUnifiedDiff tracks old and new line numbers across hunks", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -2,3 +2,4 @@ export function demo() {",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 20;",
    "+const c = 30;",
    " return a;",
  ].join("\n");

  assert.deepEqual(parseUnifiedDiff(diff), [
    { kind: "hunk", text: "@@ -2,3 +2,4 @@ export function demo() {" },
    { kind: "ctx", text: "const a = 1;", oldLine: 2, newLine: 2 },
    { kind: "del", text: "const b = 2;", oldLine: 3 },
    { kind: "add", text: "const b = 20;", newLine: 3 },
    { kind: "add", text: "const c = 30;", newLine: 4 },
    { kind: "ctx", text: "return a;", oldLine: 4, newLine: 5 },
  ]);
});

test("extractSelectedFileLines and extractSelectedDiffLines handle reversed ranges, sides, and patch fallback", () => {
  assert.deepEqual(extractSelectedFileLines("line 1\nline 2\nline 3\n", { start: 3, end: 2 }), {
    text: "line 2\nline 3",
    start: 2,
    end: 3,
  });

  assert.deepEqual(
    extractSelectedDiffLines(
      {
        diff: "",
        oldContent: "old 1\nold 2\nold 3\n",
        newContent: "new 1\nnew 2\nnew 3\n",
      },
      { start: 1, end: 2, side: "additions", endSide: "additions" },
    ),
    { text: "new 1\nnew 2", start: 1, end: 2 },
  );

  assert.deepEqual(
    extractSelectedDiffLines(
      {
        diff: "",
        oldContent: "old 1\nold 2\nold 3\n",
        newContent: "new 1\nnew 2\nnew 3\n",
      },
      { start: 2, end: 3, side: "deletions", endSide: "deletions" },
    ),
    { text: "old 2\nold 3", start: 2, end: 3 },
  );

  const patchOnly = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,2 +10,3 @@",
    " keep();",
    "-oldCall();",
    "+newCall();",
    "+extraCall();",
  ].join("\n");

  assert.deepEqual(
    extractSelectedDiffLines(
      { diff: patchOnly },
      { start: 11, end: 12, side: "additions", endSide: "additions" },
    ),
    { text: "newCall();\nextraCall();", start: 11, end: 12 },
  );
});

test("clears the deleted project's tree expansion keys only", () => {
  const values = new Map([
    ["eevee:pierre-tree-open:alpha", "[]"],
    [`eevee:pierre-tree-open:${JSON.stringify(["alpha", "/ws/a"])}`, "[]"],
    [`eevee:pierre-tree-open:${JSON.stringify(["alpha", "/ws/b"])}`, "[]"],
    ["eevee:pierre-tree-open:alpha-2", "[]"],
    [`eevee:pierre-tree-open:${JSON.stringify(["alpha-2", "/ws/a"])}`, "[]"],
    ["eevee:other", "kept"],
  ]);
  const storage = {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  clearProjectTreeExpansion("alpha", storage);
  assert.deepEqual(
    [...values.keys()],
    [
      "eevee:pierre-tree-open:alpha-2",
      `eevee:pierre-tree-open:${JSON.stringify(["alpha-2", "/ws/a"])}`,
      "eevee:other",
    ],
  );
  assert.doesNotThrow(() => clearProjectTreeExpansion("alpha"));
});
