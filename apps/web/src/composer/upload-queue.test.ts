import assert from "node:assert/strict";
import test from "node:test";
import type { MessageAttachment } from "@eevee/protocol";
import { emptyDraft, readyFile } from "./draft-model.ts";
import { openDraft } from "./draft-store.ts";
import { canRetryUpload, uploadQueue } from "./upload-queue.ts";

const image: MessageAttachment = {
  kind: "local",
  path: "/test/clock.png",
  name: "clock.png",
  size: 1,
  modifiedAt: 1,
};
const file = new File(["paint"], "note.png", { type: "image/png" });
function createStore() {
  return openDraft({
    load: () => ({ draft: { ...emptyDraft(), attachments: [readyFile(image, "original")] } }),
    save: async () => {},
  });
}

test("a failed image replacement retries the same request and File in place, without storing the File in the draft", async () => {
  const store = createStore();
  const calls: string[] = [];
  const queue = uploadQueue(store, async (id, body) => {
    assert.equal(body, file);
    calls.push(id);
    if (calls.length === 1) throw new Error("network");
    return image;
  });
  await queue.attach([file], "too large", "original");
  const failed = store.snapshot().draft.attachments[1];
  assert.ok(failed && canRetryUpload(failed));
  assert.equal(canRetryUpload(structuredClone(failed)), false);
  assert.deepEqual(Object.keys(failed).sort(), ["error", "localId", "name", "size", "status"]);
  await Promise.all([queue.retry(failed), queue.retry(failed)]);
  assert.deepEqual(calls, [failed.localId, failed.localId]);
  assert.deepEqual(store.snapshot().draft.attachments, [readyFile(image, failed.localId)]);
  queue.close();
});

for (const op of ["remove", "switch"])
  test(`${op} invalidates a late upload and keeps the original image`, async () => {
    const store = createStore();
    const delayed = Promise.withResolvers<MessageAttachment>();
    const queue = uploadQueue(store, () => delayed.promise);
    const done = queue.attach([file], "too large", "original");
    await Promise.resolve();
    const pending = store.snapshot().draft.attachments[1];
    assert.ok(pending);
    if (op === "remove") queue.remove(pending.localId);
    else queue.close();
    delayed.resolve(image);
    await done;
    const items = store.snapshot().draft.attachments;
    assert.equal(items[0]?.localId, "original");
    assert.equal(items[1]?.status, op === "remove" ? undefined : "failed");
    queue.close();
  });
