import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitFileStatusCode } from "@eevee/protocol";
import { directoryBreadcrumbs, filterDirectories } from "./directory-browser-core.ts";
import {
  closeDocumentTab,
  type DocumentTab,
  type DocumentTabs,
  documentTabId,
  openDocumentTab,
  parseDocumentTabs,
  pruneDocumentTabs,
} from "./document-tabs.ts";
import { ancestorDirPaths, buildPierreTreeData, type WorkspaceGitInfo } from "./file-tree.ts";

function treeData(
  snaps: { workspace: number; rootName: string; paths: string[] }[],
  gitMap = new Map<number, WorkspaceGitInfo>(),
  changedOnly = false,
) {
  return buildPierreTreeData({
    snapshots: snaps.map((s) => ({ ...s, truncated: false, total: s.paths.length })),
    workspaceCount: snaps.length,
    selectedWorkspace: -1,
    gitByWorkspace: gitMap,
    changedOnly,
  });
}
const git = (entries: [string, GitFileStatusCode][]): WorkspaceGitInfo => ({
  isGitRepo: true,
  statusByPath: new Map(entries),
  entries: entries.map(([relPath, status]) => ({ relPath, status })),
});

test("ancestor paths are canonical slash-terminated dirs", () => {
  assert.deepEqual(ancestorDirPaths("packages/engine/src/server.ts"), [
    "packages/",
    "packages/engine/",
    "packages/engine/src/",
  ]);
  assert.deepEqual(ancestorDirPaths("README.md"), []);
});

test("single-workspace paths stay unprefixed and merge deleted git files", () => {
  const data = treeData(
    [{ workspace: 0, rootName: "eevee", paths: ["README.md", "src/app.ts", "empty-dir/"] }],
    new Map([
      [
        0,
        git([
          ["src/app.ts", "M"],
          ["src/removed.ts", "D"],
        ]),
      ],
    ]),
  );
  assert.deepEqual(data.paths, ["README.md", "src/app.ts", "empty-dir/", "src/removed.ts"]);
  assert.deepEqual(data.gitStatus, [
    { path: "src/app.ts", status: "modified" },
    { path: "src/removed.ts", status: "deleted" },
  ]);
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

test("multi-workspace tree disambiguates duplicate names and supports changedOnly", () => {
  const snaps = [
    { workspace: 0, rootName: "app", paths: ["src/index.ts", "README.md"] },
    { workspace: 1, rootName: "app", paths: ["src/new.ts"] },
  ];
  const gitMap = new Map([
    [0, git([["src/index.ts", "M"]])],
    [1, git([["src/new.ts", "U"]])],
  ]);
  const all = treeData(snaps, gitMap);
  assert.deepEqual(all.rootDirs, ["app/", "app (2)/"]);
  assert.deepEqual(all.paths, ["app/src/index.ts", "app/README.md", "app (2)/src/new.ts"]);
  assert.equal(all.resolveFile("app (2)/src/new.ts")?.workspace, 1);
  assert.deepEqual(treeData(snaps, gitMap, true).paths, ["app/src/index.ts", "app (2)/src/new.ts"]);
});

const empty: DocumentTabs = { tabs: [], active: null };
const file = {
  kind: "file",
  workspaceId: "workspace-a",
  file: {
    path: "data/weekly.csv",
    name: "weekly.csv",
    dir: "data",
    label: "workspace-a/data/weekly.csv",
    mimeType: "text/csv",
    size: 300,
  },
} satisfies DocumentTab;
const otherFile = { ...file, workspaceId: "workspace-b" };

test("document tabs open in order, and reopening a file asks its preview to revalidate", () => {
  const docs = [file, otherFile].reduce(openDocumentTab, empty);
  const updated = { ...file, file: { ...file.file, size: 304 } };
  assert.deepEqual(openDocumentTab(docs, updated), {
    tabs: [
      { ...updated, visit: 2 },
      { ...otherFile, visit: 1 },
    ],
    active: documentTabId(file),
  });
});

test("closing tabs falls back to next/previous/Files; pruning and parsing normalize invalid state", () => {
  const docs = [file, otherFile].reduce(openDocumentTab, empty);
  const first = openDocumentTab(empty, file);
  assert.deepEqual(closeDocumentTab(docs, documentTabId(otherFile)), first);
  assert.deepEqual(closeDocumentTab(first, documentTabId(file)), empty);
  assert.deepEqual(pruneDocumentTabs(docs, new Set(["workspace-a"])), first);
  for (const raw of [null, "{", "[]"]) assert.deepEqual(parseDocumentTabs(raw), empty);
});

test("restoring a workbench drops legacy Today tabs without disturbing file tabs", () => {
  const note = { kind: "today", date: "2026-12-11" };
  const tabs = [note, file, file, null, { kind: "today", date: "bad" }];
  assert.deepEqual(parseDocumentTabs(JSON.stringify({ tabs, active: documentTabId(file) })), {
    tabs: [file],
    active: documentTabId(file),
  });
  assert.deepEqual(parseDocumentTabs(JSON.stringify({ tabs, active: "today:2026-12-11" })), {
    tabs: [file],
    active: null,
  });
});

test("directory breadcrumbs handle POSIX/Windows/UNC; filter is case-insensitive", () => {
  const paths = (p: string) => directoryBreadcrumbs(p).map(({ path }) => path);
  assert.deepEqual(paths("/home/dev/a\\b"), ["/", "/home", "/home/dev", "/home/dev/a\\b"]);
  assert.deepEqual(paths("C:\\Projects\\Eevee"), ["C:\\", "C:\\Projects", "C:\\Projects\\Eevee"]);
  assert.deepEqual(paths("\\\\server\\share\\folder"), [
    "\\\\server\\share\\",
    "\\\\server\\share\\folder",
  ]);
  const repo = { name: "Eevee", path: "/Eevee", git: true };
  assert.deepEqual(filterDirectories([repo, { name: "Docs", path: "/Docs" }], " EE "), [repo]);
});
