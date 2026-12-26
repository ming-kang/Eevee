import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ShellAdmission } from "../src/extensions/tasks/shell-admission.ts";

const router = 1 as ConversationId;
const worker = 2 as ConversationId;

test("a free shell slot admits the oldest eligible submission, skipping saturated owners", async () => {
  const slots = new ShellAdmission({ maxTotal: 2, maxPerConversation: 1 });
  const { signal } = new AbortController();
  const first = await slots.acquire(1, router, signal);
  assert.ok(first);
  const order: number[] = [];
  const request = (id: number, owner: ConversationId) =>
    slots.acquire(id, owner, signal).then((release) => {
      assert.ok(release);
      order.push(id);
      return release;
    });
  const fourth = request(4, router);
  const second = request(2, router);
  const third = await request(3, worker);
  assert.deepEqual(order, [3]);
  first();
  const releaseSecond = await second;
  assert.deepEqual(order, [3, 2]);
  first();
  third();
  await Promise.resolve();
  assert.deepEqual(order, [3, 2]);
  releaseSecond();
  (await fourth)();
  assert.deepEqual(order, [3, 2, 4]);
});

test("cancelling a queued shell removes it; a stopping process holds capacity until exit", async () => {
  const slots = new ShellAdmission({ maxTotal: 1 });
  const running = new AbortController();
  const waiting = new AbortController();
  const release = await slots.acquire(1, router, running.signal);
  assert.ok(release);
  const cancelled = slots.acquire(2, worker, waiting.signal);
  let granted = false;
  const next = slots.acquire(3, worker, new AbortController().signal).then((done) => {
    granted = true;
    return done;
  });
  waiting.abort();
  running.abort();
  assert.equal(await cancelled, undefined);
  assert.equal(await slots.acquire(4, worker, waiting.signal), undefined);
  assert.equal(granted, false);
  release();
  const finish = await next;
  assert.ok(finish);
  finish();
});
