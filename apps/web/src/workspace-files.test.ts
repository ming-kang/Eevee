import assert from "node:assert/strict";
import { test } from "node:test";
import { type GitFileStatusCode, TicketId } from "@eevee/protocol";
import { directoryBreadcrumbs, filterDirectories } from "./directory-browser-core.ts";
import {
  closeDocumentTab,
  closeOtherTabs,
  type DocumentTab,
  documentTabId,
  documentTabLabels,
  followPlace,
  forgetTicketTab,
  lastClosedTab,
  type OpenTabs,
  openDocumentTab,
  parseSavedTabs,
  pruneDocumentTabs,
  rememberClosed,
  rememberedPlace,
  restoreTabs,
  type SavedTabs,
  serializeTabs,
  spotId,
  stepToChange,
  type TabPlace,
} from "./document-tabs.ts";
import { ancestorDirPaths, buildPierreTreeData, type WorkspaceGitInfo } from "./file-tree.ts";
import { START } from "./place.ts";

function treeData(
  snaps: { workspace: number; rootName: string; paths: string[] }[],
  gitMap = new Map<number, WorkspaceGitInfo>(),
  changedOnly = false,
) {
  return buildPierreTreeData({
    snapshots: snaps.map((s) => ({ ...s, truncated: false, hidden: [], total: s.paths.length })),
    workspaceCount: snaps.length,
    selectedWorkspace: -1,
    gitByWorkspace: gitMap,
    changedOnly,
  });
}
const empty = restoreTabs({ documents: [] }, { center: "board" });
const paths = ({ documents }: OpenTabs) => documents.map(({ file }) => file.path);
const git = (entries: [string, GitFileStatusCode][]): WorkspaceGitInfo => ({
  isGitRepo: true,
  statusByPath: new Map(entries),
  entries: entries.map(([relPath, status]) => ({ relPath, status })),
});

const openTab = (path: string, workspaceId = "/work/app"): DocumentTab => ({
  workspaceId,
  file: {
    path,
    name: path.split("/").at(-1) ?? "",
    dir: "",
    label: path,
    mimeType: "a/b",
    size: 1,
  },
});

test("tabs with the same file name show just enough of the folder to tell them apart", () => {
  const labels = (...tabs: DocumentTab[]) => [...documentTabLabels(tabs).values()];
  assert.deepEqual(labels(openTab("src/index.ts"), openTab("README.md")), [
    "index.ts",
    "README.md",
  ]);
  assert.deepEqual(
    labels(
      openTab("a/core/index.ts"),
      openTab("b/core/index.ts"),
      openTab("web/index.ts"),
    ).toSorted(),
    ["index.ts · a/core", "index.ts · app/web", "index.ts · b/core"],
  );
  assert.deepEqual(labels(openTab("index.ts"), openTab("index.ts", "C:\\work\\site")), [
    "index.ts · app",
    "index.ts · site",
  ]);
});

test("closing other tabs keeps the ones named, and the newest closed tabs can come back", () => {
  const [a, b, c] = [openTab("a.md"), openTab("b.md"), openTab("c.md")];
  const kept = closeOtherTabs({ ...empty, documents: [a, b, c] }, new Set([documentTabId(b)]));
  assert.deepEqual(kept.documents, [b]);
  assert.equal(lastClosedTab(kept, [a.workspaceId]), a);
  assert.equal(lastClosedTab(openDocumentTab(kept, a), [a.workspaceId]), c);
  assert.equal(lastClosedTab(kept, []), undefined);
  assert.deepEqual(rememberClosed([a, b], [c]), [c, a, b]);
  assert.deepEqual(rememberClosed([a, b], [b]), [b, a]);
  const many = Array.from({ length: 12 }, (_, index) => openTab(`${index}.md`));
  assert.equal(rememberClosed([], many).length, 10);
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

const file = {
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
  assert.deepEqual(openDocumentTab(docs, updated).documents, [
    { ...updated, visit: 2 },
    { ...otherFile, visit: 1 },
  ]);
});

test("closing a tab offers its neighbor, and tabs of removed workspaces go away", () => {
  const docs = [file, otherFile].reduce(openDocumentTab, empty);
  const first = openDocumentTab(empty, file);
  const [opened] = first.documents;
  const closed = closeDocumentTab(docs, documentTabId(otherFile));
  assert.deepEqual(closed.tabs.documents, [opened]);
  assert.equal(closed.next, docs.documents[0]);
  assert.equal(closeDocumentTab(docs, documentTabId(file)).next, docs.documents[1]);
  assert.equal(closeDocumentTab(first, documentTabId(file)).next, undefined);
  assert.deepEqual(pruneDocumentTabs(docs, new Set(["workspace-a"])), first);
});

test("a project comes back to the tab that was open", () => {
  const workspaces = [file.workspaceId, otherFile.workspaceId];
  const ticket = { id: TicketId.from(3) };
  const saved = (place: TabPlace, tabs: Partial<SavedTabs> = {}) =>
    parseSavedTabs(
      serializeTabs(restoreTabs({ documents: [file, otherFile], ...tabs }, place), place),
    );
  const reading = saved({ center: "document", documentId: documentTabId(otherFile) });
  const place = rememberedPlace(reading, workspaces);
  assert.equal(place.center, "document");
  assert.equal(spotId(workspaces, place.file), documentTabId(otherFile));
  assert.deepEqual(rememberedPlace(reading, [file.workspaceId]), START);
  assert.deepEqual(
    rememberedPlace(
      saved({ center: "ticket", selection: { ...ticket, section: "workers" } }),
      workspaces,
    ),
    { ...START, center: "ticket", selection: ticket },
  );
  assert.deepEqual(rememberedPlace(saved({ center: "board" }, { ticket }), workspaces), START);
  const legacy = parseSavedTabs(JSON.stringify({ shown: "router", ticket }));
  assert.deepEqual(rememberedPlace(legacy, workspaces), START);
});

test("saved tabs keep their stored form, and the last document outlives the file list", () => {
  const stored = {
    documents: [file, otherFile],
    ticket: { id: TicketId.from(3) },
    shown: "document",
    file: documentTabId(otherFile),
  };
  const raw = JSON.stringify(stored);
  const fileList: TabPlace = { center: "document" };
  assert.equal(serializeTabs(restoreTabs(parseSavedTabs(raw), fileList), fileList), raw);
});

test("the last ticket keeps its tab until it is closed, even while history is still leaving it", () => {
  const selection = { id: TicketId.from(1) };
  const onTicket: TabPlace = { center: "ticket", selection };
  const reviewing = followPlace(empty, onTicket);
  const onBoard = followPlace(reviewing, { center: "board" });
  assert.equal(onBoard.ticket, selection);
  assert.equal(forgetTicketTab(onBoard, TicketId.from(2)).ticket, selection);

  const closing = followPlace(forgetTicketTab(reviewing), { ...onTicket });
  assert.equal(closing.ticket, undefined);
  const arrived = followPlace(closing, { center: "board" });
  assert.equal(arrived.ticket, undefined);
  assert.equal(followPlace(arrived, onTicket).ticket, selection);
});

test("the view beneath a ticket is the last other view, however it was reached", () => {
  const ticket = (serial: number): TabPlace => ({
    center: "ticket",
    selection: { id: TicketId.from(serial) },
  });
  const visit = (...places: TabPlace[]) => places.reduce(followPlace, empty).beneathTicket;
  const reading: TabPlace = { center: "document", documentId: documentTabId(file) };
  assert.equal(visit(ticket(1)), "board");
  assert.equal(visit(reading, ticket(1), ticket(2)), "document");
  assert.equal(visit(reading, ticket(1), { center: "board" }, ticket(1)), "board");
});

test("stepping through changes replaces only the clean tab the last step opened", () => {
  const [a, b, c] = [openTab("a.md"), openTab("b.md"), openTab("c.md")];
  const [idA, idB, idC] = [documentTabId(a), documentTabId(b), documentTabId(c)];
  const clean = new Set<string>();
  const start = openDocumentTab(empty, a);
  const atB = stepToChange(start, b, clean, idA);
  assert.deepEqual(paths(atB), ["a.md", "b.md"]);
  const atC = stepToChange(atB, c, clean, idB);
  assert.deepEqual(paths(atC), ["a.md", "c.md"]);
  assert.deepEqual(paths(stepToChange(atB, c, new Set([idB]), idB)), ["a.md", "b.md", "c.md"]);
  const backAtA = stepToChange(atC, a, clean, idC);
  assert.deepEqual(paths(backAtA), ["a.md"]);
  assert.deepEqual(paths(stepToChange(backAtA, b, clean, idA)), ["a.md", "b.md"]);
});

test("restoring tabs drops duplicate and invalid ones", () => {
  for (const raw of [null, "{", "[]"]) assert.deepEqual(parseSavedTabs(raw), { documents: [] });
  const documents = [file, file, null, { workspaceId: 1 }];
  assert.deepEqual(parseSavedTabs(JSON.stringify({ documents, ticket: { id: "nope" } })), {
    documents: [file],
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
