import assert from "node:assert/strict";
import test from "node:test";
import {
  closeDocumentTab,
  type DocumentTab,
  type DocumentTabs,
  documentTabId,
  documentTabsKey,
  openDocumentTab,
  parseDocumentTabs,
  pruneDocumentTabs,
  replaceDocumentTab,
} from "./document-tabs.ts";

const empty: DocumentTabs = { tabs: [], active: null };
const note: DocumentTab = { kind: "today", date: "2026-12-11" };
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

test("opens new tabs in order and focuses an existing tab without duplicating it", () => {
  const documents = [note, file, otherFile].reduce(openDocumentTab, empty);
  const focused = openDocumentTab(documents, note);
  assert.deepEqual(focused, { tabs: [note, file, otherFile], active: "today:2026-12-11" });
  const updated = { ...file, file: { ...file.file, size: 304 } };
  assert.deepEqual(openDocumentTab(focused, updated), {
    tabs: [note, updated, otherFile],
    active: "file:workspace-a:data/weekly.csv",
  });
});

test("jumping a Today tab to another date replaces it in place or focuses an open one", () => {
  const documents = [note, file].reduce(openDocumentTab, empty);
  const earlier: DocumentTab = { kind: "today", date: "2026-12-01" };
  assert.deepEqual(replaceDocumentTab(documents, documentTabId(note), earlier), {
    tabs: [earlier, file],
    active: "today:2026-12-01",
  });
  const both = openDocumentTab(documents, earlier);
  assert.deepEqual(replaceDocumentTab(both, documentTabId(note), earlier), {
    tabs: [note, file, earlier],
    active: "today:2026-12-01",
  });
});

test("keeps the active tab or Files when closing an inactive tab", () => {
  const documents = [note, file, otherFile].reduce(openDocumentTab, empty);
  assert.deepEqual(closeDocumentTab(documents, documentTabId(file)), {
    tabs: [note, otherFile],
    active: documentTabId(otherFile),
  });
  assert.deepEqual(closeDocumentTab({ ...documents, active: null }, documentTabId(note)), {
    tabs: [file, otherFile],
    active: null,
  });
  assert.equal(closeDocumentTab(documents, "note:unknown"), documents);
});

test("keeps distinct file tabs when colons occur in workspace IDs or paths", () => {
  const colonInPath = { ...file, file: { ...file.file, path: "nested:weekly.csv" } };
  const colonInWorkspace = {
    ...file,
    workspaceId: "workspace-a:nested",
    file: { ...file.file, path: "weekly.csv" },
  };
  const documents = [colonInPath, colonInWorkspace].reduce(openDocumentTab, empty);
  assert.deepEqual(documents.tabs, [colonInPath, colonInWorkspace]);
  assert.deepEqual(parseDocumentTabs(JSON.stringify(documents)), documents);
});

test("closing the active tab selects its next neighbor, then previous, then Files", () => {
  const documents = [note, file, otherFile, file].reduce(openDocumentTab, empty);
  const next = closeDocumentTab(documents, documentTabId(file));
  assert.deepEqual(next, { tabs: [note, otherFile], active: documentTabId(otherFile) });
  const previous = closeDocumentTab(next, documentTabId(otherFile));
  assert.deepEqual(previous, { tabs: [note], active: documentTabId(note) });
  assert.deepEqual(closeDocumentTab(previous, documentTabId(note)), empty);
});

test("prunes removed workspaces while keeping Today tabs", () => {
  const documents = [file, note, otherFile].reduce(openDocumentTab, empty);
  assert.deepEqual(pruneDocumentTabs(documents, new Set([file.workspaceId])), {
    tabs: [file, note],
    active: documentTabId(note),
  });
  assert.equal(
    pruneDocumentTabs(documents, new Set([file.workspaceId, otherFile.workspaceId])),
    documents,
  );
});

test("parses project-scoped storage and normalizes invalid, duplicate, and stale selections", () => {
  const storage = new Map([
    [
      documentTabsKey("one"),
      JSON.stringify({
        tabs: [note, file, otherFile, note, file, null, { kind: "file", workspaceId: "bad" }],
        active: documentTabId(otherFile),
      }),
    ],
    [documentTabsKey("two"), JSON.stringify({ tabs: [note], active: documentTabId(file) })],
  ]);
  assert.equal(documentTabsKey("one"), "eevee:doc-tabs:one");
  assert.deepEqual(parseDocumentTabs(storage.get(documentTabsKey("one")) ?? null), {
    tabs: [note, file, otherFile],
    active: documentTabId(otherFile),
  });
  assert.deepEqual(parseDocumentTabs(storage.get(documentTabsKey("two")) ?? null), {
    tabs: [note],
    active: null,
  });
  for (const raw of [null, "{", "null", "[]", '{"tabs":{}}']) {
    assert.deepEqual(parseDocumentTabs(raw), empty);
  }
});

test("drops saved Today tabs whose date is malformed", () => {
  assert.deepEqual(
    parseDocumentTabs(
      JSON.stringify({
        tabs: [note, { kind: "today", date: "yesterday" }, { kind: "note", noteId: "x" }],
      }),
    ),
    { tabs: [note], active: null },
  );
});
