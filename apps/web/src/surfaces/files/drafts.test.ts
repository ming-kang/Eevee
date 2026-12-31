import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId } from "@eevee/protocol";
import { draftStorage } from "./drafts.ts";

const doc = {
  projectId: ProjectId.parse("p-43e621adb6"),
  workspace: "ws-a",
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
  assert.equal(loaded.read({ ...doc, workspace: "ws-b" }), undefined);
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
