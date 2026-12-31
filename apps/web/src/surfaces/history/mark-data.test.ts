import assert from "node:assert/strict";
import test from "node:test";
import { type HistoryMark, ProjectId, type TreeRow } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { client } from "../../lib/client.ts";
import { batchMessages, loadMarks, writeMark } from "./mark-data.ts";
import {
  knownMarks,
  markRequest,
  personalMark,
  replaceMarked,
  sameMark,
  shareMarks,
  watchMessage,
} from "./marks.ts";

const project = ProjectId.parse("p-421a17ee-6b7d-4e80-9370-ef587e0d6390");
const second = ProjectId.parse("p-421a17ee-6b7d-4e80-9370-ef587e0d6391");
const router: HistoryMark = { author: "router", text: "Reference", references: [4] };
const note = { text: "My note", references: [3, 4] };
const mine: HistoryMark = { author: "user", ...note };
const row = (entryId: number, marks: HistoryMark[] = []): TreeRow => ({
  entryId,
  source: "assistant",
  marks,
  at: 1,
  preview: "text",
});

test("Batch exact reads per project, deduplicate, split at 100, and never substitute a neighboring message", async () => {
  const batches: [ProjectId, number[]][] = [];
  const lookup = batchMessages(async (id, ids) => {
    batches.push([id, ids]);
    return ids
      .filter((n) => n !== 5)
      .map((n) => row(n))
      .reverse();
  });
  const first = lookup(project, 1);
  assert.equal(first, lookup(project, 1));
  const results = await Promise.all([
    ...Array.from({ length: 102 }, (_, i) => lookup(project, i + 1)),
    lookup(second, 1),
  ]);
  assert.equal(results[4], undefined);
  assert.equal(results[100]?.entryId, 101);
  assert.deepEqual(
    batches.filter(([p]) => p === project).map(([, ids]) => ids.length),
    [100, 2],
  );
  assert.deepEqual(
    batches.filter(([p]) => p === second),
    [[second, [1]]],
  );
});

test("Quick mark and undo compare only personal state; preserve exact previous text and link order", () => {
  assert.equal(personalMark([router]), null);
  assert.deepEqual(personalMark([router, mine]), note);
  assert.deepEqual(markRequest(8, null, { text: "", references: [] }), {
    entryId: 8,
    expected: null,
    text: "",
    references: [],
  });
  assert.deepEqual(markRequest(8, note, null), { entryId: 8, expected: note, remove: true });
  assert.deepEqual(markRequest(8, null, note), { entryId: 8, expected: null, ...note });
  assert.ok(sameMark(note, { ...note, references: [3, 4] }));
  assert.ok(!sameMark(note, { ...note, references: [4, 3] }));
});

test("A slow Chat lookup cannot replace a newer write; double reads share one pending request", async (t) => {
  const pending = Promise.withResolvers<{ rows: TreeRow[] }>();
  const calls = t.mock.method(client, "lookupRouterMessages", () => pending.promise);
  const read = loadMarks(project, 41);
  assert.equal(loadMarks(project, 41), read);
  shareMarks(project, 41, [mine, router]);
  pending.resolve({ rows: [row(41, [router])] });
  assert.deepEqual(await read, [mine, router]);
  assert.deepEqual(knownMarks(project, 41), [mine, router]);
  assert.equal(calls.mock.callCount(), 1);
});

test("A failed lookup never becomes an empty mark and may be retried", async (t) => {
  const calls = t.mock.method(client, "lookupRouterMessages", async () => ({
    rows: [row(45, [mine])],
  }));
  calls.mock.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  await assert.rejects(loadMarks(project, 45), /offline/);
  assert.equal(knownMarks(project, 45), undefined);
  assert.deepEqual(await loadMarks(project, 45), [mine]);
});

test("Concurrent attempts produce one conditional write; only the acknowledged server marks are shared", async (t) => {
  const pending = Promise.withResolvers<{ ok: true; marks: HistoryMark[] }>();
  const writes = t.mock.method(client, "markRouterMessage", () => pending.promise);
  const first = writeMark(project, 43, null, note);
  const duplicate = writeMark(project, 43, null, note);
  assert.equal(await duplicate, undefined);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(knownMarks(project, 43), undefined);
  pending.resolve({ ok: true, marks: [mine, router] });
  assert.deepEqual(await first, [mine, router]);
  assert.deepEqual(knownMarks(project, 43), [mine, router]);
});

test("Conflicting undo refreshes the actual newer note instead of reporting success or replacing it", async (t) => {
  const newest: HistoryMark = { ...mine, text: "Newer" };
  t.mock.method(client, "markRouterMessage", async () => {
    throw new EeveeApiError(409, { code: "revision_conflict", message: "changed" });
  });
  t.mock.method(client, "lookupRouterMessages", async () => ({
    rows: [row(44, [router, newest])],
  }));
  await assert.rejects(writeMark(project, 44, null, note));
  assert.deepEqual(knownMarks(project, 44), [router, newest]);
});

test("Mounted Chat marks survive cache eviction and do not subscribe to unrelated IDs", () => {
  let updates = 0;
  const stop = watchMessage(project, 12, () => updates++);
  try {
    shareMarks(project, 12, [mine]);
    for (let id = 1000; id < 1400; id++) shareMarks(project, id, [], "read");
    shareMarks(second, 12, []);
    assert.equal(updates, 1);
    assert.deepEqual(knownMarks(project, 12), [mine]);
  } finally {
    stop();
  }
});

test("Removing then undoing a filtered result restores either edge and preserves both pages and both cursors", () => {
  const page = {
    conversationId: 1,
    rows: Array.from({ length: 53 }, (_, i) => row(100 - i, [mine])),
    older: true,
    newer: true,
  };
  for (const message of [page.rows[0], page.rows[43], page.rows.at(-1)]) {
    assert.ok(message);
    const removed = replaceMarked(page, message.entryId);
    assert.equal(removed.rows.length, 52);
    assert.deepEqual(replaceMarked(removed, message.entryId, message, true), page);
  }
  assert.equal(replaceMarked(page, 3, row(3, [mine])), page);
});
