import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryRecord } from "@earendil-works/pi-durable";
import {
  InMemoryLeafStore,
  MemoryForest,
  type MemoryLeafStore,
  type MemorySearchInput,
  NO_SUMMARIES,
  searchMemory,
  storeLeafReader,
  zoomMemory,
} from "@eevee/memory";
import { MemoryIngest } from "../src/memory-ingest.ts";
import { MEMORY_PROJECTION_VERSION } from "../src/memory-projection.ts";
import { EntryLog, NOTES_ONLY_WORD, pagerOf, paperScenario, T2, T4 } from "./memory-scenario.ts";

async function ingested(entries: readonly EntryRecord[], store = new InMemoryLeafStore()) {
  await new MemoryIngest(store, pagerOf(entries)).sync(BACKGROUND_CONTEXT);
  return store;
}

const ids = (store: MemoryLeafStore, input: MemorySearchInput) =>
  searchMemory(store, input).hits.map((hit) => hit.leafId);

test("the paper scenario recall paths find their evidence", async () => {
  const { log } = paperScenario();
  const store = await ingested(log.entries);
  const forest = new MemoryForest(storeLeafReader(store), NO_SUMMARIES);
  assert.equal(store.status().ready, true);
  assert.equal(store.status().leafCount, 18);

  assert.equal(ids(store, { sources: ["report"], since: "2026-12-01", until: "2026-12-01" })[0], 9);
  assert.deepEqual(ids(store, { ticketId: T2, sources: ["report"] }), [9, 6]);

  assert.deepEqual(ids(store, { query: "强化学习" }), [0]);
  const why = zoomMemory(store, forest, { span: "0", around: 1 });
  assert.deepEqual(why.kind === "leaf" ? why.after.map((item) => item.leafId) : [], [1]);

  assert.deepEqual(ids(store, { ticketId: T2, order: "oldest" }), [6, 7, 9]);
  const blocked = zoomMemory(store, forest, { span: "6", around: 3 });
  assert.deepEqual(
    blocked.kind === "leaf" ? blocked.after.map((item) => item.leafId) : [],
    [7, 8, 9],
  );

  assert.deepEqual(ids(store, { ticketId: T4, sources: ["report"] }), [15, 12, 11]);
  assert.deepEqual(ids(store, { query: "毫秒", sources: ["user", "inbox"] }), [14]);
  assert.deepEqual(ids(store, { query: "120ms", sources: ["user", "inbox"] }), [14]);
  assert.deepEqual(ids(store, { query: "times new roman", sources: ["user"] }), [10]);
  assert.deepEqual(ids(store, { query: "双栏" }), [10]);
  assert.deepEqual(ids(store, { query: "Figure 3" }), []);
  assert.deepEqual(ids(store, { query: NOTES_ONLY_WORD }), []);
});

test("a word read from a file is only found once a report delivers it", async () => {
  const log = new EntryLog();
  log.user("check the notes");
  log.assistant([log.tool("read")]);
  log.toolResult(`notes mention ${NOTES_ONLY_WORD}`);
  log.assistant(["queued a Ticket"]);
  log.report(T2, "review", `delivered ${NOTES_ONLY_WORD} analysis`);
  const store = await ingested(log.entries);
  assert.deepEqual(ids(store, { query: NOTES_ONLY_WORD }), [2]);
});

test("ingest resumes from its cursor and rebuilds when the projection version changes", async () => {
  const { log } = paperScenario();
  const store = new InMemoryLeafStore(MEMORY_PROJECTION_VERSION);
  const half = log.entries.slice(0, 40);
  await ingested(half, store);
  const partial = store.status().leafCount;
  assert.ok(partial > 0 && partial < 18);
  await ingested(log.entries, store);
  assert.equal(store.status().leafCount, 18);

  const replayed = await ingested(log.entries);
  assert.deepEqual(store.getLeaves(0, 18), replayed.getLeaves(0, 18));

  const stale = new InMemoryLeafStore(MEMORY_PROJECTION_VERSION - 1);
  stale.appendBatch({
    leaves: [{ ...replayed.getLeaves(0, 1)[0], text: "stale" } as never],
    cursorEntryId: 1,
    ready: true,
  });
  const ingest = new MemoryIngest(stale, pagerOf(log.entries));
  assert.deepEqual(stale.status(), {
    ready: false,
    leafCount: 0,
    cursorEntryId: 0,
    projectionVersion: MEMORY_PROJECTION_VERSION,
  });
  await ingest.sync(BACKGROUND_CONTEXT);
  assert.deepEqual(stale.getLeaves(0, 18), replayed.getLeaves(0, 18));
});
