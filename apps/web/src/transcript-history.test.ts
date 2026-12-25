import assert from "node:assert/strict";
import test from "node:test";
import {
  asConversationView,
  BACKGROUND_CONTEXT,
  ConversationTranscript,
  type ConversationViewPayload,
  type TranscriptItem as DurableItem,
  type EntryId,
  type EntryRecordPayload,
  httpEntryLoader,
  syntheticWindowView,
  withAbortSignal,
} from "@eevee/protocol";
import {
  isToolStep,
  reduceTranscript,
  silenceBackgroundCoordination,
  toolAnchor,
  turnAfter,
} from "./transcript.ts";
import {
  entryIdFromKey,
  gapItemKey,
  type ReadEntries,
  readAround,
  reduceTranscriptItems,
} from "./transcript-history.ts";
import { buildQuotedTargets, findMatches, focusRowKey } from "./transcript-targets.ts";
import { turnPreviews } from "./turn-rail-core.ts";

const signal = new AbortController().signal;
const ctx = BACKGROUND_CONTEXT;
const entry = (id: number, role = "user", content: unknown = `line ${id}`): EntryRecordPayload => ({
  id,
  conversationId: 1,
  kind: "message",
  model: [{ role, content }],
});
const viewOf = (
  entries: readonly EntryRecordPayload[],
  before?: number,
  docs: Record<string, Record<string, unknown>> = {},
): ConversationViewPayload => ({
  conversation: { id: 1 },
  entries: [...entries],
  ...(before === undefined ? {} : { before }),
  docs,
});

function fixture(n: number, step = 10) {
  const all = Array.from({ length: n }, (_, i) => entry(step * (i + 1)));
  const calls: Parameters<ReadEntries>[0][] = [];
  const read: ReadEntries = async (options) => {
    calls.push(options);
    options.signal?.throwIfAborted();
    const matches = all.filter(
      ({ id }) => id >= (options.minEntryId ?? 0) && id <= (options.maxEntryId ?? Infinity),
    );
    if (options.order !== "ascending") matches.reverse();
    const limit = options.limit ?? 50;
    const entries = matches.slice(0, limit);
    return {
      entries,
      ...(matches.length > entries.length ? { nextCursor: `opaque:${matches[limit]?.id}` } : {}),
    };
  };
  return { all, read, calls };
}

const entryIds = (items: readonly DurableItem[]) =>
  items.flatMap((item) => (item.kind === "entry" ? [Number(item.entry.id)] : []));
const gapsOf = (items: readonly DurableItem[]) =>
  items.flatMap((item) => (item.kind === "gap" ? [item] : []));

test("httpEntryLoader maps query, limit, abort signal and page boundary without touching entry ids", async () => {
  const { read, calls } = fixture(20, 7);
  const load = httpEntryLoader(read);
  const controller = new AbortController();
  const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
  const page = await load(
    { minEntryId: 21 as EntryId, maxEntryId: 63 as EntryId, order: "ascending" },
    3,
    context,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    minEntryId: 21,
    maxEntryId: 63,
    order: "ascending",
    limit: 3,
    signal: controller.signal,
  });
  assert.deepEqual(
    page.items.map((item) => Number(item.id)),
    [21, 28, 35],
  );
  assert.notEqual(page.next, undefined);
  const last = await load(
    { maxEntryId: 14 as EntryId, order: "descending" },
    2,
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(
    last.items.map((item) => Number(item.id)),
    [14, 7],
  );
  assert.equal(last.next, undefined);
});

test("ConversationTranscript initial window, loadEarlier and resume keep exact order and stable references", async () => {
  const { read, calls } = fixture(140);
  const transcript = new ConversationTranscript(httpEntryLoader(read), { pageSize: 50 });
  assert.equal(transcript.resume, undefined);

  const initial = transcript.merge(asConversationView(viewOf([entry(1390), entry(1400)], 1380)));
  assert.equal(initial.items[0]?.kind, "earlier");
  assert.deepEqual(entryIds(initial.items), [1390, 1400]);
  assert.deepEqual(transcript.resume, { from: 1401 });

  const beforeDocMerge = initial;
  const docOnly = transcript.merge(
    asConversationView(
      viewOf([entry(1390), entry(1400)], 1380, { "pi.live": { run: { turns: 1 } } }),
    ),
  );
  assert.equal(docOnly.items, beforeDocMerge.items);
  assert.equal(docOnly.items[1], beforeDocMerge.items[1]);

  const [p1, p2] = [transcript.loadEarlier(ctx), transcript.loadEarlier(ctx)];
  const older = await p1;
  await p2;
  assert.equal(calls.length, 1);
  assert.deepEqual(
    entryIds(older.items),
    Array.from({ length: 52 }, (_, i) => 890 + i * 10),
  );
  assert.equal(entryIds(older.items).at(-1), 1400);
  assert.ok(calls[0]?.order === "descending");
  assert.equal(calls[0]?.maxEntryId, 1380);

  const afterLoad = transcript.loadEarlier(ctx);
  await afterLoad;
  const resumed = transcript.merge(asConversationView(viewOf([entry(1410)], 1400)));
  assert.deepEqual(entryIds(resumed.items).slice(-4), [1380, 1390, 1400, 1410]);

  for (
    let guard = 0;
    guard < 10 && transcript.merge(asConversationView(viewOf([], 1))).items[0]?.kind !== "entry";
    guard++
  ) {
    await transcript.loadEarlier(ctx);
  }
  const all = transcript.merge(asConversationView(viewOf([entry(1410)], 1400)));
  assert.equal(all.items[0]?.kind, "entry");
  assert.equal(entryIds(all.items).length, 141);
});

test("fillGap fills holes from a disconnected resume window, shares concurrent loads and tolerates holes", async () => {
  const all = Array.from({ length: 120 }, (_, i) => entry(10 * (i + 1)));
  const read: ReadEntries = async (options) => {
    const matches = all.filter(
      ({ id }) => id > (options.minEntryId ?? 0) - 1 && id <= (options.maxEntryId ?? Infinity),
    );
    if (options.order === "descending") matches.reverse();
    const limit = options.limit ?? 50;
    const entries = matches.slice(0, limit);
    return { entries, ...(matches.length > entries.length ? { nextCursor: "next" } : {}) };
  };
  let calls = 0;
  const countingRead: ReadEntries = async (options) => {
    calls++;
    return read(options);
  };
  const transcript = new ConversationTranscript(httpEntryLoader(countingRead), { pageSize: 40 });
  transcript.merge(asConversationView(viewOf([entry(50)], 40)));
  const later = transcript.merge(asConversationView(viewOf([entry(1010)], 1000)));
  const gap = gapsOf(later.items)[0];
  assert.ok(gap);
  assert.deepEqual([gap.after, gap.upTo], [50, 1010]);

  const first = transcript.fillGap(gap, ctx);
  const second = transcript.fillGap(gap, ctx);
  const [filled] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(entryIds(filled.items).slice(0, 6), [50, 60, 70, 80, 90, 100]);
  assert.equal(entryIds(filled.items).at(-1), 1010);

  let current = filled;
  for (let i = 0; i < 20; i++) {
    const nextGap = gapsOf(current.items)[0];
    if (!nextGap) break;
    current = await transcript.fillGap(nextGap, ctx);
  }
  assert.equal(gapsOf(current.items).length, 0);
  assert.deepEqual(
    entryIds(current.items),
    all.map(({ id }) => id).filter((id) => id >= 50 && id <= 1010),
  );
  const earliest = await transcript.loadEarlier(ctx);
  assert.deepEqual(entryIds(earliest.items).slice(0, 4), [10, 20, 30, 40]);
});

test("empty gap pages with non-contiguous entry ids close the gap instead of throwing", async () => {
  const sparse = [entry(10), entry(50)];
  const read: ReadEntries = async (options) => ({
    entries: sparse.filter(
      ({ id }) => id >= (options.minEntryId ?? 0) && id <= (options.maxEntryId ?? Infinity),
    ),
  });
  const transcript = new ConversationTranscript(httpEntryLoader(read), { pageSize: 50 });
  transcript.merge(asConversationView(viewOf([entry(10)], undefined)));
  const later = transcript.merge(asConversationView(viewOf([entry(50)], 40)));
  const gap = gapsOf(later.items)[0];
  assert.ok(gap);
  const filled = await transcript.fillGap(gap, ctx);
  assert.equal(gapsOf(filled.items).length, 0);
  assert.deepEqual(entryIds(filled.items), [10, 50]);
});

test("readAround locates distant targets with two bounded reads and merges via synthetic window", async () => {
  const { read, calls } = fixture(1300);
  const latest = viewOf([entry(12990), entry(13000)], 12980);
  const transcript = new ConversationTranscript(httpEntryLoader(read), { pageSize: 60 });
  transcript.merge(asConversationView(latest));
  const pending = readAround(read, 1010, 13000, signal);
  assert.equal(calls.length, 2);
  const target = await pending;
  assert.ok(target);
  assert.equal(target.entries.length, 61);
  assert.equal(target.entries[30]?.id, 1010);
  assert.equal(target.before, 700);

  const merged = transcript.merge(syntheticWindowView(latest, target.entries, target.before));
  const gap = gapsOf(merged.items).at(-1);
  assert.ok(gap);
  assert.equal(gap.after, 1310);
  assert.equal(gap.upTo, 12990);
  const reduced = reduceTranscriptItems(merged.items);
  assert.ok(reduced.past.some((item) => item.kind === "gap"));
  assert.equal(reduced.current.finalItems[0]?.key, "12990:0");

  assert.equal(await readAround(read, 555, 700, signal), undefined);
  assert.equal((await readAround(read, 550, 700, signal))?.entries.at(-1)?.id, 700);
  assert.equal(await readAround(read, 710, 700, signal), undefined);
  await assert.rejects(readAround(read, 550, 700, AbortSignal.abort()), { name: "AbortError" });
});

test("entryIdFromKey and reduceTranscriptItems preserve retry and UI item keys", () => {
  assert.equal(entryIdFromKey("110:2"), 110);
  assert.equal(entryIdFromKey("thought:89:0"), 89);
  assert.equal(entryIdFromKey("question:q-8"), undefined);
  assert.equal(entryIdFromKey("0:0"), undefined);

  const transcript = new ConversationTranscript(httpEntryLoader(fixture(20).read));
  const merged = transcript.merge(
    asConversationView(
      viewOf([
        { ...entry(2, "assistant"), kind: "pi.assistant" },
        {
          id: 8,
          conversationId: 1,
          kind: "eevee.router-retry",
          edits: [{ target: 2, action: "omit" }],
        },
        { ...entry(9, "assistant"), kind: "pi.assistant" },
      ]),
    ),
  );
  const reduced = reduceTranscriptItems(merged.items);
  assert.deepEqual(
    reduced.current.finalItems.flatMap((row) =>
      row.kind === "assistant" ? [row.markEntryId] : [],
    ),
    [undefined, 9],
  );
  assert.equal(gapItemKey({ after: 3, upTo: 9 }), "gap:3:9");
});

test("committed work carries its source even if an earlier page regroups its steps", () => {
  const call = (id: number) =>
    entry(id, "assistant", [{ type: "toolCall", name: "read", id: `task:${id}`, arguments: {} }]);
  const fragment = reduceTranscript([call(12)]);
  const group = fragment[0];
  assert.ok(group?.kind === "worked");
  const key = toolAnchor(group.steps[0]);
  assert.ok(key);
  assert.equal(entryIdFromKey(key), 12);
  const joined = reduceTranscript([call(11), call(12)]);
  assert.equal(focusRowKey(joined, key), joined[0]?.key);
  assert.equal(focusRowKey(joined, "12:9"), undefined);
});

test("a gap cuts off tool pairing, origin, reply previews and unaddressed text quotes", async () => {
  const all = [
    entry(2, "user", "review this"),
    entry(3, "assistant", [{ type: "toolCall", name: "read", id: "call", arguments: {} }]),
    entry(12, "toolResult", "secret"),
    entry(14, "assistant", "new answer"),
    entry(15, "user", "> review this"),
  ];
  const read: ReadEntries = async (options) => ({
    entries: all.filter(({ id }) => id <= (options.maxEntryId ?? Infinity)),
  });
  const transcript = new ConversationTranscript(httpEntryLoader(read));
  transcript.merge(asConversationView(viewOf(all.slice(0, 2))));
  const merged = transcript.merge(asConversationView(viewOf(all.slice(2), 10)));
  const { past, current } = reduceTranscriptItems(merged.items);
  assert.ok(gapsOf(merged.items).length === 1);
  const work = past[1];
  assert.ok(work?.kind === "worked");
  const step = work.steps[0];
  assert.ok(step && isToolStep(step));
  assert.equal(step.status, "unpaired");
  assert.equal(turnAfter(past).origin, "unknown");
  const rows = [...past, ...current.finalItems];
  assert.equal(
    silenceBackgroundCoordination(rows).filter((item) => item.kind === "worked").length,
    1,
  );
  assert.equal(turnPreviews(rows)[0]?.answer, "");
  assert.deepEqual(
    buildQuotedTargets(rows, (text) => (text.startsWith("> ") ? text.slice(2) : undefined)).size,
    0,
  );
  assert.deepEqual(
    findMatches(rows, "review").map((match) => match.key),
    ["2:0", "15:0"],
  );
});
