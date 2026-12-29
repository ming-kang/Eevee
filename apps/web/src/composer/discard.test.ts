import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId } from "@eevee/protocol";
import { emptyDraft } from "./draft-model.ts";
import type { DraftShelf } from "./draft-storage.ts";
import { discardProjectDraft, draftStore, openDraft } from "./draft-store.ts";

test("discard invalidates pending restore, timers, stale editors and send completions", async () => {
  const restored = Promise.withResolvers<DraftShelf>();
  let writes = 0;
  const save = async () => {
    writes++;
  };
  const pending = openDraft({ load: () => restored.promise, save });
  pending.discard();
  restored.resolve({ draft: { ...emptyDraft(), text: "stale" } });
  await restored.promise;
  assert.deepEqual(pending.snapshot().draft, emptyDraft());
  const send = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<void>();
  const store = openDraft({ load: () => ({ draft: { ...emptyDraft(), text: "original" } }), save });
  const sending = store.send(async () => {
    accepted.resolve();
    return send.promise;
  }, "steer");
  await accepted.promise;
  store.change((d) => ({ ...d, text: "typing" }));
  store.discard();
  store.discard();
  store.change((d) => ({ ...d, text: "unmount" }));
  store.flush();
  send.resolve();
  await sending;
  assert.deepEqual(store.snapshot().draft, emptyDraft());
  assert.equal(writes, 1);
});

test("discard while persisting a send never starts a late network request", async () => {
  const saved = Promise.withResolvers<void>();
  const store = openDraft({
    load: () => ({ draft: { ...emptyDraft(), text: "message" } }),
    save: () => saved.promise,
  });
  let posts = 0;
  const sending = store.send(async () => {
    posts++;
  }, "followUp");
  store.discard();
  saved.resolve();
  await sending;
  assert.equal(posts, 0);
});

test("project removal is idempotent and scoped, including unmounted overflow markers", async () => {
  const projects = [1, 2, 3].map((n) =>
    ProjectId.parse(`p-11111111-1111-4111-8111-11111111111${n}`),
  );
  const key = (id: ProjectId) => `eevee-next:draft:${id}`;
  const [one, two, three] = projects as [ProjectId, ProjectId, ProjectId];
  const entries = new Map<string, string>([[key(three), "indexed"]]);
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => entries.get(k),
      setItem: (k: string, v: string) => entries.set(k, v),
      removeItem: (k: string) => entries.delete(k),
    },
  });
  try {
    for (const id of [one, two]) {
      const store = draftStore(id);
      store.change((d) => ({ ...d, text: id }));
      store.flush();
    }
    const first = draftStore(one);
    first.change((d) => ({ ...d, text: "late" }));
    discardProjectDraft(one);
    discardProjectDraft(one);
    discardProjectDraft(three);
    await new Promise((r) => setTimeout(r, 225));
    assert.equal(entries.has(key(one)), false);
    assert.equal(entries.has(key(three)), false);
    assert.ok(entries.get(key(two))?.includes(two));
    assert.equal(draftStore(two).snapshot().draft.text, two);
    assert.notEqual(draftStore(one), first);
    assert.equal(draftStore(one).snapshot().draft.text, "");
  } finally {
    for (const id of projects) discardProjectDraft(id);
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
