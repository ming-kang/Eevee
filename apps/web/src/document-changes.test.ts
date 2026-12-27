import assert from "node:assert/strict";
import { test } from "node:test";
import { type WorkspaceGitEntry, workspaceKey } from "@eevee/protocol";
import { parseQuickOpen } from "./command-palette.ts";
import { expandedPatchLines, findInLines, patchLines, sourceLines } from "./document-find-core.ts";
import { previewMode } from "./document-preview.ts";
import { findChange, listChanges } from "./workspace-changes.ts";

const PATCH = "@@ -1,3 +1,3 @@\n one\n-two old\n+two new\n three\n";

test("find counts every occurrence, ignoring case and kinds of whitespace", () => {
  const lines = sourceLines("const Value = value;\r\nother\nVALUE\u00a0x");
  assert.deepEqual(findInLines(lines, " value "), [
    { line: 1, occurrence: 0 },
    { line: 1, occurrence: 1 },
    { line: 3, occurrence: 0 },
  ]);
  assert.equal(findInLines(lines, "value x").length, 1);
  assert.deepEqual(findInLines(lines, "  "), []);
});

test("find in a diff tells removed lines from the current ones", () => {
  assert.deepEqual(findInLines(patchLines(PATCH), "two"), [
    { line: 2, removed: true, occurrence: 0 },
    { line: 2, occurrence: 0 },
  ]);
  assert.deepEqual(
    expandedPatchLines(PATCH, "one\ntwo new\nthree\nfour").map(({ text }) => text),
    ["one", "two old", "two new", "three", "four"],
  );
  const tail = "@@ -2,2 +2,1 @@\n two\n-gone\n";
  assert.deepEqual(
    expandedPatchLines(tail, "one\ntwo").map(({ text }) => text),
    ["one", "two", "gone"],
  );
});

const entry = (relPath: string, status: WorkspaceGitEntry["status"] = "M") => ({ relPath, status });
const git = (...entries: WorkspaceGitEntry[]) => ({
  isGitRepo: true,
  statusByPath: new Map(entries.map((item) => [item.relPath, item.status])),
  entries,
});

test("changes walk in the same order as the file tree", () => {
  const roots = ["C:\\work\\app", "C:\\work\\site"];
  const changes = listChanges(
    new Map([
      [
        workspaceKey("C:\\work\\app"),
        git(entry("README.md"), entry("src/z.ts"), entry("src/lib/a.ts"), entry("docs/b.md")),
      ],
      [workspaceKey("C:\\work\\site"), git(entry("index.html"))],
    ]),
    roots,
  );
  assert.deepEqual(
    changes.map(({ file }) => file.label),
    ["app/docs/b.md", "app/src/lib/a.ts", "app/src/z.ts", "app/README.md", "site/index.html"],
  );
  assert.equal(findChange(changes, roots, "src/z.ts", "C:\\work\\app")?.file.path, "src/z.ts");
  assert.equal(
    findChange(changes, roots, "C:\\work\\site\\index.html")?.file.workspace,
    workspaceKey("C:\\work\\site"),
  );
  assert.equal(findChange(changes, roots, "src/z.ts", "C:\\work\\site"), undefined);
});

test("a file changed by a run opens as a diff only while Git still has one", () => {
  const focus = { path: "a.ts", workspace: "ws-app" as const, diff: true as const, deliveredAt: 1 };
  assert.equal(previewMode(undefined, focus, 1, "M", false).mode, "diff");
  assert.equal(previewMode(undefined, focus, 1, "U", false).mode, "file");
  assert.equal(previewMode(undefined, focus, 1, undefined, false).mode, "file");
  const asked = { path: "a.ts", workspace: "ws-app" as const, diff: true as const };
  assert.equal(previewMode(undefined, asked, 1, undefined, false).mode, "unavailable");
  assert.equal(previewMode(undefined, asked, 1, "U", false).mode, "diff");
});

test("quick open reads a line number after the file name", () => {
  assert.deepEqual(parseQuickOpen("src/main.ts:42"), { search: "src/main.ts", line: 42 });
  assert.deepEqual(parseQuickOpen("main.ts:42:7"), { search: "main.ts", line: 42 });
  assert.deepEqual(parseQuickOpen("main.ts:"), { search: "main.ts" });
  assert.deepEqual(parseQuickOpen("C:"), { search: "C:" });
  assert.deepEqual(parseQuickOpen(" readme "), { search: "readme" });
});
