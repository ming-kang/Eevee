import assert from "node:assert/strict";
import test from "node:test";
import {
  closeDocumentTab,
  type DocumentTab,
  type DocumentTabs,
  deriveNoteTitle,
  documentTabId,
  documentTabsKey,
  openDocumentTab,
  parseDocumentTabs,
  pruneDocumentTabs,
  replaceDocumentTab,
} from "./document-tabs.ts";

const empty: DocumentTabs = { tabs: [], active: null };
const note: DocumentTab = { kind: "note", noteId: "weekly" };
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
  assert.deepEqual(focused, { tabs: [note, file, otherFile], active: "note:weekly" });
  const updated = { ...file, file: { ...file.file, size: 304 } };
  assert.deepEqual(openDocumentTab(focused, updated), {
    tabs: [note, updated, otherFile],
    active: "file:workspace-a:data/weekly.csv",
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

test("prunes deleted notes and removed workspaces without losing surviving tabs", () => {
  const documents = [file, note, otherFile, note].reduce(openDocumentTab, empty);
  assert.deepEqual(pruneDocumentTabs(documents, new Set(), new Set([file.workspaceId])), {
    tabs: [file],
    active: documentTabId(file),
  });
  assert.equal(
    pruneDocumentTabs(
      documents,
      new Set([note.noteId]),
      new Set([file.workspaceId, otherFile.workspaceId]),
    ),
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

test("supports local draft-note tabs, in-place promotion, pruning, and title derivation", () => {
  const draft: DocumentTab = { kind: "draft-note", draftId: "draft-1" };
  const opened = [file, draft, otherFile].reduce(openDocumentTab, empty);
  const focused = openDocumentTab(opened, draft);
  assert.equal(focused.active, "draft-note:draft-1");

  const pruned = pruneDocumentTabs(focused, new Set(), new Set([file.workspaceId]));
  assert.deepEqual(pruned, { tabs: [file, draft], active: "draft-note:draft-1" });

  const promoted = replaceDocumentTab(pruned, documentTabId(draft), note);
  assert.deepEqual(promoted, { tabs: [file, note], active: "note:weekly" });

  assert.deepEqual(parseDocumentTabs(JSON.stringify(focused)), {
    tabs: [file, otherFile],
    active: null,
  });

  assert.equal(deriveNoteTitle("# Research Plan\nbody", "Untitled"), "Research Plan");
  assert.equal(deriveNoteTitle("\n\n- [ ] Check baselines\nmore", "Untitled"), "Check baselines");
  assert.equal(deriveNoteTitle("   \n\t ", "Untitled"), "Untitled");
});
