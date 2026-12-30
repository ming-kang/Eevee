import assert from "node:assert/strict";
import test from "node:test";
import type { Workspace, WorkspaceTreeSnapshot } from "@eevee/protocol";
import { buildIndex, fileMatches, ordinaryOpenIds, visibleRows } from "./tree-model.ts";

const roots: Workspace[] = [
  { key: "ws-a", path: "/one/manual", binding: 1 },
  { key: "ws-b", path: "/two/manual", binding: 2 },
];
const snapshots: WorkspaceTreeSnapshot[] = roots.map(({ key }) => ({
  workspace: key,
  rootName: "manual",
  paths: ["a/b/c/doc.txt", "src/nested/foo.ts"],
  hidden: ["src/dist"],
  total: 2,
  truncated: key === "ws-b",
}));
const parent = { workspace: "ws-a" as const, path: "src/dist" };
const opened = new Set(["ws-a/", "ws-a/src", "ws-a/src/dist"]);
test("Browsing projects only loaded children, never searches temporary files or duplicates Git paths", () => {
  const pages = new Map([
    [
      "ws-a/src/dist",
      {
        paths: ["src/dist/files/", "src/dist/part.js", "src/dist/entry.js"],
        nextCursor: "page2",
        truncated: false,
      },
    ],
  ]);
  const index = buildIndex(
    roots,
    snapshots,
    [
      {
        workspace: "ws-a",
        isGitRepo: true,
        entries: [{ relPath: "src/dist/entry.js", status: "M" }],
      },
    ],
    undefined,
    pages,
  );
  const shown = visibleRows(index, "ws-a", opened, false);
  assert.deepEqual(
    shown.filter((r) => r.ignored).map((r) => r.notice ?? r.name),
    ["dist", "files", "entry.js", "part.js", "more"],
  );
  assert.equal(index.rows.get("ws-a/src/dist/entry.js")?.status, "M");
  assert.equal(fileMatches(index, undefined, false, "part.js").length, 0);
  assert.deepEqual(
    visibleRows(index, "ws-a", opened, true).map((r) => r.path),
    ["src", "src/dist", "src/dist/entry.js"],
  );
  const after = buildIndex(roots, snapshots, [], { ...parent, path: "src/dist/part.js" });
  assert.equal(after.rows.get("ws-a/src/dist/part.js")?.label, "one/manual/src/dist/part.js");
  assert.equal(after.rows.has("ws-a/src/dist/files"), false);
  assert.equal(fileMatches(after, undefined, false, "part.js").length, 0);
});
test("A revealed path shows one load action, never reopens an old branch after navigating away", () => {
  const target = { ...parent, path: "src/dist/index.html" };
  const index = buildIndex(roots, snapshots, [], target, new Map());
  const current = visibleRows(index, "ws-a", ordinaryOpenIds(index, opened, target), false);
  assert.deepEqual(
    current.filter((row) => row.ignored).map((row) => row.notice ?? row.name),
    ["dist", "index.html", "load"],
  );
  const elsewhere = buildIndex(roots, snapshots, [], undefined, new Map());
  assert.deepEqual([...ordinaryOpenIds(elsewhere, opened)], ["ws-a/", "ws-a/src"]);
});

test("Empty and hard-limited folders differ from a folder with another page", () => {
  for (const [nextCursor, truncated, expected] of [
    [undefined, false, "empty"],
    ["page2", true, "moreLimited"],
    [undefined, true, "truncated"],
  ] as const) {
    const pages = new Map([["ws-a/src/dist", { paths: [], truncated, nextCursor }]]);
    const index = buildIndex(roots, snapshots, [], undefined, pages);
    assert.equal(visibleRows(index, "ws-a", opened, false).find((r) => r.notice)?.notice, expected);
  }
});

test("Loading a revealed child before its parent keeps both pages when the reveal moves", () => {
  const pages = new Map([
    ["ws-a/src/dist/assets", { paths: ["src/dist/assets/icon.svg"], truncated: false }],
    ["ws-a/src/dist", { paths: ["src/dist/assets/"], truncated: false }],
  ]);
  const index = buildIndex(roots, snapshots, [], undefined, pages);
  const shown = visibleRows(index, "ws-a", ordinaryOpenIds(index, opened), false);
  assert.ok(shown.some((row) => row.path === "src/dist/assets/icon.svg"));
});
test("Only complete ordinary chains compact; root, ignored siblings, truncation and explicit directory targets stop merging", () => {
  const index = buildIndex(roots, snapshots, []);
  const rows = visibleRows(index, undefined, new Set(["ws-a/", "ws-b/", "ws-a/a/b/c"]), false);
  assert.deepEqual(
    rows.map((r) => r.name),
    ["one/manual", "a/b/c", "doc.txt", "src", "two/manual", "a", "src"],
  );
  assert.equal(rows[2]?.depth, 2);
  assert.equal(rows[2]?.parent, "ws-a/a/b/c");
  const target = buildIndex(roots, snapshots, [], { ...parent, path: "a/b", directory: true });
  assert.ok(
    visibleRows(target, "ws-a", new Set(["ws-a/a", "ws-a/a/b"]), false).some(
      (r) => r.id === "ws-a/a/b",
    ),
  );
});
