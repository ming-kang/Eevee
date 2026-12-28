import assert from "node:assert/strict";
import { test } from "node:test";
import { type GitFileStatusCode, TicketId, WorkerId, type WorkspaceKey } from "@eevee/protocol";
import { formatAddress, parseAddress } from "./address.ts";
import { directoryBreadcrumbs, filterDirectories } from "./directory-browser-core.ts";
import {
  closeOtherTabs,
  closeTab,
  type DocumentTab,
  documentTabId,
  documentTabLabels,
  followPlace,
  forgetTicketTab,
  lastClosedTab,
  type OpenTabs,
  openDocumentTab,
  openRoots,
  parseSavedTabs,
  pruneDocumentTabs,
  rememberClosed,
  rememberedPlace,
  restoreTabs,
  serializeTabs,
  spotId,
  stepToChange,
  tabId,
  tabPlace,
  tabSpot,
} from "./document-tabs.ts";
import { ancestorDirPaths, buildPierreTreeData, type WorkspaceGitInfo } from "./file-tree.ts";
import { mobileView, readerPlace, START, ticketPlace } from "./place.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

const [app, site, another, filesystem] = roots(
  "/work/app",
  "C:\\work\\site",
  "C:\\other\\site",
  "/",
);
assert.ok(app && site && another && filesystem);

function treeData(
  snaps: { workspace: WorkspaceKey; rootName: string; paths: string[] }[],
  gitMap = new Map<WorkspaceKey, WorkspaceGitInfo>(),
  changedOnly = false,
) {
  return buildPierreTreeData({
    snapshots: snaps.map((s) => ({ ...s, truncated: false, hidden: [], total: s.paths.length })),
    workspaceCount: snaps.length,
    gitByWorkspace: gitMap,
    changedOnly,
  });
}
const empty = restoreTabs({ items: [] }, START);
const paths = ({ items }: OpenTabs) =>
  items.map((tab) => ("file" in tab ? tab.file.path : tabId(tab)));
const git = (entries: [string, GitFileStatusCode][]): WorkspaceGitInfo => ({
  isGitRepo: true,
  statusByPath: new Map(entries),
  entries: entries.map(([relPath, status]) => ({ relPath, status })),
});

const openTab = (path: string, root = app): DocumentTab => ({
  root,
  file: {
    path,
    name: path.split("/").at(-1) ?? "",
    dir: "",
    label: path,
    mimeType: "a/b",
    size: 1,
  },
});

test("history and task readers each reuse one independent, addressable tab", () => {
  const history = readerPlace("history");
  const tasks = readerPlace("tasks");
  let tabs = openDocumentTab(empty, openTab("README.md"));
  tabs = followPlace(tabs, ticketPlace({ id: TicketId.parse("t-1") }));
  for (const place of [history, tasks, history]) {
    tabs = followPlace(tabs, place);
    assert.equal(tabs.active, place.center);
    assert.equal(mobileView(place), place.center);
    const hash = formatAddress("p-01234567", place);
    assert.equal(hash, `#/p-01234567/${place.center}`);
    assert.equal(parseAddress(hash).place.center, place.center);
  }
  assert.deepEqual(paths(tabs), ["README.md", "t-1", "history", "tasks"]);
  const saved = parseSavedTabs(serializeTabs(tabs));
  assert.deepEqual(rememberedPlace(saved, []), history);
  const { next, tabs: closed } = closeTab(pruneDocumentTabs(tabs, [], new Set()), "history");
  assert.ok(next);
  assert.deepEqual(tabPlace(next), tasks);
  assert.deepEqual(paths(closed), ["t-1", "tasks"]);
  assert.deepEqual(lastClosedTab(closed, []), { reader: "history" });
});

test("same-name tabs keep the distinguishing folder separate from the truncated file name", () => {
  const labels = (...tabs: DocumentTab[]) => [...documentTabLabels(tabs).values()];
  assert.deepEqual(labels(openTab("src/index.ts"), openTab("README.md")), [
    { title: "index.ts" },
    { title: "README.md" },
  ]);
  assert.deepEqual(
    labels(openTab("a/core/index.ts"), openTab("b/core/index.ts"), openTab("web/index.ts")),
    [
      { title: "a/core/index.ts", folder: "a/core" },
      { title: "b/core/index.ts", folder: "b/core" },
      { title: "web/index.ts", folder: "web" },
    ],
  );
  assert.deepEqual(labels(openTab("index.ts"), openTab("index.ts", site)), [
    { title: "app/index.ts", folder: "app" },
    { title: "site/index.ts", folder: "site" },
  ]);
});

test("root files with matching workspace names include the distinguishing parent", () => {
  const root = openTab("README.md", filesystem);
  const work = openTab("README.md", site);
  const other = openTab("README.md", another);
  const labels = documentTabLabels([root, work, other]);
  assert.deepEqual(labels.get(documentTabId(root)), { title: "/README.md", folder: "/" });
  assert.equal(labels.get(documentTabId(work))?.title, "work/site/README.md");
  assert.equal(labels.get(documentTabId(other))?.title, "other/site/README.md");
});

test("overflow titles lead with the folder for long names containing a middle dot", () => {
  const file = "long reader implementation · preview.ts";
  const src = openTab(`src/${file}`);
  const tests = openTab(`tests/${file}`);
  const labels = documentTabLabels([src, tests]);
  assert.deepEqual(labels.get(documentTabId(src)), { title: `src/${file}`, folder: "src" });
  assert.deepEqual(labels.get(documentTabId(tests)), { title: `tests/${file}`, folder: "tests" });
});

test("closing other tabs keeps the ones named, and the newest closed tabs can come back", () => {
  const [a, b, c] = [openTab("a.md"), openTab("b.md"), openTab("c.md")];
  const kept = closeOtherTabs({ ...empty, items: [a, b, c] }, new Set([documentTabId(b)]));
  assert.deepEqual(kept.items, [b]);
  assert.equal(lastClosedTab(kept, [a.root]), a);
  assert.equal(lastClosedTab(openDocumentTab(kept, a), [a.root]), c);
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
    [{ workspace: "ws-a", rootName: "eevee", paths: ["README.md", "src/app.ts", "empty-dir/"] }],
    new Map<WorkspaceKey, WorkspaceGitInfo>([
      [
        "ws-a",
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
    workspace: "ws-a",
    path: "src/app.ts",
    name: "app.ts",
    dir: "src",
    label: "src/app.ts",
    mimeType: "text/typescript",
    size: 0,
  });
});

test("multi-workspace tree disambiguates duplicate names and supports changedOnly", () => {
  const snaps: Parameters<typeof treeData>[0] = [
    { workspace: "ws-a", rootName: "app", paths: ["src/index.ts", "README.md"] },
    { workspace: "ws-b", rootName: "app", paths: ["src/new.ts"] },
  ];
  const gitMap = new Map<WorkspaceKey, WorkspaceGitInfo>([
    ["ws-a", git([["src/index.ts", "M"]])],
    ["ws-b", git([["src/new.ts", "U"]])],
  ]);
  const all = treeData(snaps, gitMap);
  assert.deepEqual(all.rootDirs, ["app/", "app (2)/"]);
  assert.deepEqual(all.paths, ["app/src/index.ts", "app/README.md", "app (2)/src/new.ts"]);
  assert.equal(all.resolveFile("app (2)/src/new.ts")?.workspace, "ws-b");
  assert.deepEqual(treeData(snaps, gitMap, true).paths, ["app/src/index.ts", "app (2)/src/new.ts"]);
});

const file = {
  root: app,
  file: {
    path: "data/weekly.csv",
    name: "weekly.csv",
    dir: "data",
    label: "workspace-a/data/weekly.csv",
    mimeType: "text/csv",
    size: 300,
  },
} satisfies DocumentTab;
const otherFile = { ...file, root: site };

test("document tabs open in order, and reopening a file asks its preview to revalidate", () => {
  const docs = [file, otherFile].reduce(openDocumentTab, empty);
  const updated = { ...file, file: { ...file.file, size: 304 } };
  assert.deepEqual(openDocumentTab(docs, updated).items, [
    { ...updated, visit: 2 },
    { ...otherFile, visit: 1 },
  ]);
});

test("closing a tab offers its neighbor, and tabs of removed workspaces go away", () => {
  const docs = [file, otherFile].reduce(openDocumentTab, empty);
  const first = openDocumentTab(empty, file);
  const [opened] = first.items;
  const closed = closeTab(docs, documentTabId(otherFile));
  assert.deepEqual(closed.tabs.items, [opened]);
  assert.equal(closed.next, docs.items[0]);
  assert.equal(closeTab(docs, documentTabId(file)).next, docs.items[1]);
  assert.equal(closeTab(first, documentTabId(file)).next, undefined);
  assert.deepEqual(pruneDocumentTabs(docs, [app], new Set()), first);
});

test("a tab with unsaved changes outlives its workspace and keeps its own address", () => {
  const docs = [file, otherFile].reduce(openDocumentTab, empty);
  const unsaved = new Set([documentTabId(otherFile)]);
  assert.deepEqual(pruneDocumentTabs(docs, [], unsaved).items, [docs.items[1]]);
  for (const workspaces of [[app], [another, app], [another]]) {
    const roots = openRoots(workspaces, [otherFile]);
    assert.equal(spotId(roots, tabSpot(otherFile)), documentTabId(otherFile));
    assert.equal(spotId(roots, { path: "a.md" }), spotId(workspaces, { path: "a.md" }));
  }
});

test("project restore remembers the visible tab, without selecting a Ticket on the Board", () => {
  const workspaces = [file.root, otherFile.root];
  const id = TicketId.from(3);
  const reading = restoreTabs(
    { items: [file, { ticketId: id }, otherFile] },
    { center: "document", documentId: documentTabId(otherFile) },
  );
  const saved = (tabs: OpenTabs) => parseSavedTabs(serializeTabs(tabs));
  const place = rememberedPlace(saved(reading), workspaces);
  assert.equal(place.center, "document");
  assert.equal(spotId(workspaces, place.file), documentTabId(otherFile));
  assert.deepEqual(rememberedPlace(saved(reading), [file.root]), START);
  const home = saved(followPlace(reading, START));
  assert.deepEqual(rememberedPlace(home, workspaces), START);
  assert.deepEqual(home.items, reading.items);
  const ticket = saved(followPlace(reading, ticketPlace({ id, workerId: WorkerId.from(3) })));
  assert.deepEqual(rememberedPlace(ticket, []), ticketPlace({ id }));
  assert.deepEqual(restoreTabs(ticket, START).items, reading.items);
});

test("the mobile file list remembers the last document", () => {
  const stored = { items: [file, otherFile], active: documentTabId(otherFile) };
  const raw = JSON.stringify(stored);
  assert.equal(serializeTabs(restoreTabs(parseSavedTabs(raw), { center: "document" })), raw);
});

test("Tickets, files and Worker links share an ordered tab strip keyed by the Ticket", () => {
  const id = TicketId.from(1);
  const other = TicketId.from(2);
  const first = followPlace(empty, ticketPlace({ id }));
  const docs = openDocumentTab(first, file);
  const both = followPlace(docs, ticketPlace({ id: other }));
  const back = followPlace(both, ticketPlace({ id, workerId: WorkerId.from(7), entryId: 10 }));
  assert.deepEqual(back.items.map(tabId), [id, documentTabId(file), other]);
  assert.equal(followPlace(back, ticketPlace({ id })), back);
  assert.equal(followPlace(back, START).items, back.items);
  const closed = closeTab(back, id);
  assert.equal(closed.next, back.items[1]);
  const reopen = lastClosedTab(closed.tabs, []);
  assert.ok(reopen);
  assert.deepEqual(tabPlace(reopen), ticketPlace({ id }));
  const restored = followPlace(followPlace(closed.tabs, START), tabPlace(reopen));
  assert.deepEqual(restored.items.map(tabId), [documentTabId(file), other, id]);
  assert.equal(lastClosedTab(restored, []), undefined);
  const remaining = closeOtherTabs(restored, new Set([other, documentTabId(file)]));
  assert.deepEqual(remaining.items.map(tabId), [documentTabId(file), other]);
  assert.deepEqual(pruneDocumentTabs(remaining, [], new Set()).items, [{ ticketId: other }]);
  assert.equal(lastClosedTab(forgetTicketTab(remaining, id), []), undefined);
  assert.deepEqual(forgetTicketTab(remaining, other).items.map(tabId), [documentTabId(file)]);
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
  for (const raw of [null, "{", "[]"]) assert.deepEqual(parseSavedTabs(raw), { items: [] });
  const ticket = { ticketId: TicketId.from(3) };
  const items = [file, ticket, file, null, { root: 1 }, { ticketId: "nope" }, ticket];
  assert.deepEqual(parseSavedTabs(JSON.stringify({ items, active: "t-7" })), {
    items: [file, ticket],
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
