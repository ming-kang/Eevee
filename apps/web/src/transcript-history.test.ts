import assert from "node:assert/strict";
import test from "node:test";
import type { EntryRecordPayload } from "@eevee/protocol";
import {
  isToolStep,
  reduceTranscript,
  silenceBackgroundCoordination,
  toolAnchor,
  turnOriginAfter,
} from "./transcript.ts";
import {
  entryIdFromKey,
  type HistoryWindow,
  mergeWindow,
  type ReadEntries,
  readAround,
  readEarlier,
  readGap,
  reduceWindows,
} from "./transcript-history.ts";
import { buildQuotedTargets, findMatches, focusRowKey } from "./transcript-targets.ts";
import { turnPreviews } from "./turn-rail-core.ts";

const signal = new AbortController().signal;
const entry = (id: number, role = "user", content: unknown = `line ${id}`): EntryRecordPayload => ({
  id,
  conversationId: 1,
  kind: "message",
  model: [{ role, content }],
});
const windowOf = (before: number | undefined, ...ids: number[]): HistoryWindow => ({
  before,
  entries: ids.map((id) => entry(id)),
});
const ids = (windows: readonly HistoryWindow[]) =>
  windows.map(({ entries }) => entries.map((row) => row.id));

test("only the current response can be marked after a retry, even across loaded windows", () => {
  const answer = (id: number) => ({ ...entry(id, "assistant"), kind: "pi.assistant" });
  const { past, current } = reduceWindows([
    { entries: [answer(2)] },
    {
      before: 6,
      entries: [
        answer(7),
        {
          id: 8,
          conversationId: 1,
          kind: "eevee.router-retry",
          edits: [
            { target: 2, action: "omit" },
            { target: 7, action: "replace" },
          ],
        },
        answer(9),
      ],
    },
  ]);
  assert.deepEqual(
    [...past, ...current.finalItems].flatMap((row) =>
      row.kind === "assistant" ? [row.markEntryId] : [],
    ),
    [undefined, undefined, 9],
  );
});

function fixture(n: number) {
  const all = Array.from({ length: n }, (_, i) => entry(10 * (i + 1)));
  const calls: Parameters<ReadEntries>[0][] = [];
  const read: ReadEntries = async (options) => {
    calls.push(options);
    options.signal?.throwIfAborted();
    const matches = all.filter(
      ({ id }) => id >= (options.minEntryId ?? 0) && id <= (options.maxEntryId ?? Infinity),
    );
    if (options.order === "descending") matches.reverse();
    const entries = matches.slice(0, options.limit);
    return { entries, nextCursor: matches.length > entries.length ? "more" : undefined };
  };
  return { read, calls };
}

test("a distant quote uses two concurrent bounded reads, keeps live messages and leaves an explicit gap", async () => {
  const { read, calls } = fixture(1300);
  const latest = windowOf(12980, 12990, 13000);
  const pending = readAround(read, 1010, 13000, signal);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.signal === signal && (call.limit ?? Infinity) <= 32));
  const target = await pending;
  assert.ok(target);
  assert.equal(target.entries.length, 61);
  assert.equal(target.entries[30]?.id, 1010);
  assert.equal(target.before, 700);
  const windows = mergeWindow([latest], target);
  assert.equal(windows.length, 2);
  assert.equal(windows.at(-1), latest);
  const { past, current } = reduceWindows(windows);
  const gap = past.at(-1);
  assert.ok(gap?.kind === "gap");
  assert.equal(gap.after, 1310);
  assert.equal(gap.before, 12980);
  assert.equal(current.finalItems[0]?.key, "12990:0");
  const page = await readGap(read, gap, signal);
  assert.equal(calls.length, 3);
  assert.equal(page.entries[0]?.id, 1320);
  assert.equal(page.entries.length, 60);
  assert.equal(mergeWindow(windows, page)[0]?.entries.at(-1)?.id, 1910);
});

test("real predecessors, not numeric distance, close gaps and preserve rolled-off live rows", async () => {
  const { read } = fixture(140);
  const latest = windowOf(1390, 1400);
  const around = await readAround(read, 1070, 1400, signal);
  assert.ok(around);
  const split = mergeWindow([latest], around);
  const gap = reduceWindows(split).past.at(-1);
  assert.ok(gap?.kind === "gap");
  const joined = mergeWindow(split, await readGap(read, gap, signal));
  assert.equal(joined.length, 1);
  assert.deepEqual(
    joined[0]?.entries.slice(-4).map((row) => row.id),
    [1370, 1380, 1390, 1400],
  );
  const older = await readEarlier(read, 770, signal);
  assert.equal(older.entries.length, 60);
  assert.equal(older.before, 160);
  const first = await readEarlier(read, 170, signal);
  assert.equal(first.before, undefined);
  assert.equal(mergeWindow(mergeWindow(joined, older), first)[0]?.entries.length, 140);
  const old = [windowOf(undefined, 11, 35, 62)];
  assert.equal(mergeWindow(old, windowOf(11, 35, 62)), old);
  assert.deepEqual(ids(mergeWindow(old, windowOf(35, 62, 78))), [[11, 35, 62, 78]]);
  assert.deepEqual(ids(mergeWindow(old, windowOf(62, 92))), [[11, 35, 62, 92]]);
  assert.deepEqual(ids(mergeWindow(old, windowOf(70, 92))), [[11, 35, 62], [92]]);
});

test("out-of-order overlapping windows bridge multiple gaps without duplicating entries", () => {
  const old = [windowOf(undefined, 2, 4), windowOf(10, 12, 14), windowOf(20, 22)];
  const result = mergeWindow(old, windowOf(2, 4, 6, 8, 10, 12, 14, 16, 18, 20));
  assert.deepEqual(ids(result), [[2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]]);
  assert.equal(result[0]?.before, undefined);
  assert.equal(mergeWindow(result, windowOf(10, 12, 14)), result);
});

test("never land on a neighbour, follow past a frozen record, or load cancelled pages", async () => {
  const { read } = fixture(100);
  assert.equal(await readAround(read, 555, 700, signal), undefined);
  assert.equal((await readAround(read, 550, 700, signal))?.entries.at(-1)?.id, 700);
  assert.equal(await readAround(read, 710, 700, signal), undefined);
  assert.equal(entryIdFromKey("110:2"), 110);
  assert.equal(entryIdFromKey("thought:89:0"), 89);
  assert.equal(entryIdFromKey("question:q-8"), undefined);
  assert.equal(entryIdFromKey("0:0"), undefined);
  assert.equal(entryIdFromKey("1.5:0"), undefined);
  await assert.rejects(readAround(read, 550, 700, AbortSignal.abort()), { name: "AbortError" });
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

test("a gap cuts off tool pairing, origin, reply previews and unaddressed text quotes", () => {
  const { past, current } = reduceWindows([
    {
      entries: [
        entry(2, "user", "review this"),
        entry(3, "assistant", [{ type: "toolCall", name: "read", id: "call", arguments: {} }]),
      ],
    },
    {
      before: 10,
      entries: [
        { ...entry(12), model: [{ role: "toolResult", toolCallId: "call", content: "secret" }] },
        entry(14, "assistant", "new answer"),
        entry(15, "user", "> review this"),
      ],
    },
  ]);
  const work = past[1];
  assert.ok(work?.kind === "worked");
  const step = work.steps[0];
  assert.ok(step && isToolStep(step));
  assert.equal(step.status, "unpaired");
  assert.equal(turnOriginAfter(past), "unknown");
  const rows = [...past, ...current.finalItems];
  assert.equal(
    silenceBackgroundCoordination(rows).filter((item) => item.kind === "worked").length,
    1,
  );
  assert.equal(turnPreviews(rows)[0]?.answer, "");
  assert.equal(
    buildQuotedTargets(rows, (text) => (text.startsWith("> ") ? text.slice(2) : undefined)).size,
    0,
  );
  assert.deepEqual(
    findMatches(rows, "review").map((match) => match.key),
    ["2:0", "15:0"],
  );
});
