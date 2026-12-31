import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, type WorkspaceKey } from "@eevee/protocol";
import { draftStorage } from "./drafts.ts";

const doc = {
  projectId: ProjectId.parse("p-43e621adb6"),
  workspace: "ws-1",
  path: "file.md",
} as const;
const draft = {
  workspace: doc.workspace,
  path: doc.path,
  mtimeMs: 32.7,
  sha256: "a".repeat(64),
  binding: 4,
  text: "unsaved",
};
function session(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}
test("Draft identity survives reload and isolates workspace, project, and file", () => {
  const storage = session();
  const first = draftStorage(() => storage);
  first.update(doc, draft);
  const loaded = draftStorage(() => storage);
  assert.deepEqual(loaded.read(doc), draft);
  assert.equal(loaded.read({ ...doc, workspace: "ws-2" }), undefined);
  assert.equal(loaded.read({ ...doc, path: "other.md" }), undefined);
  assert.equal(loaded.read({ ...doc, projectId: ProjectId.parse("p-1111111111") }), undefined);
  loaded.update(doc);
  assert.equal(draftStorage(() => storage).read(doc), undefined);
});
test("project work root drafts persist and reject invalid workspace keys on reload", () => {
  const storage = session();
  const workDoc = { ...doc, workspace: "work" } as const;
  const workDraft = { ...draft, workspace: "work" as const, binding: 1 };
  draftStorage(() => storage).update(workDoc, workDraft);
  const loaded = draftStorage(() => storage);
  assert.deepEqual(loaded.read(workDoc), workDraft);
  assert.deepEqual(loaded.list(doc.projectId), [workDraft]);
  const key = storage.key(0);
  assert.ok(key);
  storage.setItem(key, JSON.stringify({ ...workDraft, workspace: "work2" }));
  assert.equal(draftStorage(() => storage).read(workDoc), undefined);
});

test("canonical numeric and work keys restore while zero, leading-zero and legacy keys are refused", () => {
  const invalid = [
    "ws-0",
    "ws-01",
    "ws-0000000000000001",
    "ws-a",
    "ws-",
    "work2",
    "WS-1",
    "ws-1000000000000000",
  ];
  for (const workspace of invalid) {
    const storage = session();
    const value = { ...draft, workspace };
    storage.setItem(`eevee:editor:${doc.projectId}/${workspace}/file.md`, JSON.stringify(value));
    assert.equal(
      draftStorage(() => storage).read({ ...doc, workspace: workspace as WorkspaceKey }),
      undefined,
      workspace,
    );
  }
  for (const workspace of ["ws-1", "ws-999999999999999"] as const) {
    const storage = session();
    const value = { ...draft, workspace };
    draftStorage(() => storage).update({ ...doc, workspace }, value);
    assert.deepEqual(draftStorage(() => storage).read({ ...doc, workspace }), value);
  }
});

test("same canonical workspace key is isolated by project across reload and deletion", () => {
  const storage = session();
  const first = draftStorage(() => storage);
  const otherProject = ProjectId.parse("p-1111111111");
  const otherDoc = { ...doc, projectId: otherProject };
  const otherDraft = { ...draft, text: "other project" };
  first.update(doc, draft);
  first.update(otherDoc, otherDraft);
  const loaded = draftStorage(() => storage);
  assert.deepEqual(loaded.read(doc), draft);
  assert.deepEqual(loaded.read(otherDoc), otherDraft);
  assert.deepEqual(loaded.list(doc.projectId), [draft]);
  assert.deepEqual(loaded.list(otherProject), [otherDraft]);
  loaded.update(otherDoc);
  assert.equal(loaded.read(otherDoc), undefined);
  assert.deepEqual(draftStorage(() => storage).read(doc), draft);
});

test("Restoration refuses drafts without a valid snapshot digest", () => {
  const storage = session();
  draftStorage(() => storage).update(doc, draft);
  const key = storage.key(0);
  assert.ok(key);
  for (const sha256 of [undefined, "", "a".repeat(63), [draft.sha256]]) {
    storage.setItem(key, JSON.stringify({ ...draft, sha256 }));
    assert.equal(draftStorage(() => storage).read(doc), undefined);
  }
});
test("Failed writes keep edits; late saves cannot remove a newer edit or submit twice", async () => {
  const storage = session();
  const state = draftStorage(() => storage);
  state.update(doc, draft);
  await assert.rejects(
    state.save(doc, draft, async () => {
      throw Error("conflict");
    }),
  );
  assert.equal(state.read(doc), draft);
  const deferred = Promise.withResolvers<void>();
  const saving = state.save(doc, draft, () => deferred.promise);
  assert.equal(await state.save(doc, draft, () => assert.fail()), false);
  const newest = { ...draft, text: "second" };
  state.update(doc, newest);
  deferred.resolve();
  assert.equal(await saving, false);
  assert.deepEqual(draftStorage(() => storage).read(doc), newest);
  await state.save(doc, newest, async () => {});
  assert.equal(state.read(doc), undefined);
});
test("Storage failure keeps in-memory edits and refuses to claim they are persisted", () => {
  const state = draftStorage(() => {
    throw Error("quota");
  });
  state.update(doc, draft);
  assert.equal(state.hasUnsynced(), true);
  assert.equal(state.read(doc)?.text, "unsaved");
  state.update(doc);
  assert.equal(state.hasUnsynced(), false);
});
