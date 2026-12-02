import assert from "node:assert/strict";
import { test } from "node:test";
import { createSerialSaver, type SyncStatus } from "../src/lib/auto-save.ts";

test("createSerialSaver serializes concurrent updates and merges patches queued while in flight", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const statuses: SyncStatus[] = [];
  let releaseFirst: (() => void) | undefined;

  const saver = createSerialSaver<Record<string, unknown>, Record<string, unknown>>({
    merge: (prev, next) => ({ ...prev, ...next }),
    save: async (patch) => {
      sent.push(patch);
      if (sent.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return patch;
    },
    onStatusChange: (status) => statuses.push(status),
    savedResetMs: 0,
  });

  saver.enqueue({ title: "Alpha" });
  saver.enqueue({ workspaces: ["/a"] });
  saver.enqueue({ title: "Beta" });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { title: "Alpha" });

  releaseFirst?.();
  await saver.flush();

  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { workspaces: ["/a"], title: "Beta" });
  assert.equal(statuses.at(-1), "saved");
  assert.equal(saver.hasPending(), false);
});

test("createSerialSaver merges debounced writes and flushes immediately on demand", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const saved: Array<Record<string, unknown>> = [];

  const saver = createSerialSaver<Record<string, unknown>, Record<string, unknown>>({
    merge: (prev, next) => ({ ...prev, ...next }),
    save: async (patch) => {
      sent.push(patch);
      return patch;
    },
    onSuccess: (res) => saved.push(res),
    savedResetMs: 0,
  });

  saver.schedule({ title: "Draft 1" }, 5_000);
  saver.schedule({ instructions: "Keep it brief" }, 5_000);
  assert.equal(sent.length, 0);
  assert.equal(saver.hasPending(), true);

  await saver.flush();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { title: "Draft 1", instructions: "Keep it brief" });
  assert.deepEqual(saved[0], { title: "Draft 1", instructions: "Keep it brief" });
  assert.equal(saver.hasPending(), false);
});

test("createSerialSaver surfaces errors without wedging subsequent saves", async () => {
  const errors: string[] = [];
  const statuses: SyncStatus[] = [];
  let attempt = 0;

  const saver = createSerialSaver<{ readonly value: number }>({
    merge: (_prev, next) => next,
    save: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("disk busy");
    },
    onError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
    onStatusChange: (status) => statuses.push(status),
    savedResetMs: 0,
  });

  saver.enqueue({ value: 1 });
  await saver.flush();
  assert.deepEqual(errors, ["disk busy"]);
  assert.equal(statuses.at(-1), "error");

  saver.enqueue({ value: 2 });
  await saver.flush();
  assert.equal(statuses.at(-1), "saved");
});
