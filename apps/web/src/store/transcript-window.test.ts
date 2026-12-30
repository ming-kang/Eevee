import assert from "node:assert/strict";
import test from "node:test";
import { ConversationTranscript, syntheticWindowView } from "@eevee/protocol";
import { canPrefetch, TranscriptWindow } from "./transcript-window.ts";

const base = { conversation: { id: 1 }, docs: {}, entries: [] };
const page = (first: number, count: number) =>
  syntheticWindowView(
    base,
    Array.from({ length: count }, (_, i) => ({
      id: first + i * 5,
      kind: "message",
      conversationId: 1,
    })),
    first > 1 ? first - 5 : undefined,
  );

function makeWindow() {
  return new TranscriptWindow(
    () =>
      new ConversationTranscript(async () => {
        throw Error("unexpected network access");
      }),
  );
}

test("visible replies on both sides of dense work keep their intervening entries until scrolled away", () => {
  const window = makeWindow();
  window.visible = [301, 1101, 2411, 2531];
  const before = window.merge(page(1, 540));
  const protectedItems = window.bound(before, 301);
  assert.equal(protectedItems, before);
  window.visible = [301];
  const after = window.bound(protectedItems, 301);
  assert.equal(after.filter((item) => item.kind === "entry").length, 300);
  assert.equal(after.filter((item) => item.kind === "gap").length, 1);
});

test("even a screen with more than 1200 folded entries keeps its visible landmarks within a hard bound", () => {
  const window = makeWindow();
  window.visible = [301, 501, 2371, 5731, 6121, 6851];
  const items = window.bound(window.merge(page(1, 1400)), 301);
  const ids: number[] = items.flatMap((item) => (item.kind === "entry" ? [item.entry.id] : []));
  assert.equal(ids.length, 1200);
  assert.ok(window.visible.every((id) => ids.includes(id)));
  assert.equal(ids.at(-1), 6996);
  assert.ok(items.some((item) => item.kind === "gap"));
});

test("prefetch distance counts loaded records, not sparse id gaps", () => {
  const entries = page(2001, 300).entries;
  assert.ok(canPrefetch(entries, 2501, 2001));
  assert.ok(!canPrefetch(entries, 3496, 2001));
  assert.ok(canPrefetch(entries.slice(0, 240), 3196, 2001));
});

test("a full page window of 300 entries does not split a visible group just to count the earlier marker", () => {
  const window = makeWindow();
  window.anchor = 3476;
  const items = window.bound(window.merge(page(2001, 300)));
  assert.equal(items[0]?.kind, "earlier");
  assert.equal(items.length, 301);
  assert.ok(!items.some((item) => item.kind === "gap"));
});

test("advancing the older edge retains its page plus the reader and live tail, not just the last radius", () => {
  const window = makeWindow();
  window.anchor = 2951;
  const items = window.bound(window.merge(page(2001, 360)), 2301);
  const ids: number[] = items.flatMap((item) => (item.kind === "entry" ? [item.entry.id] : []));
  assert.equal(ids[0], 2001);
  assert.ok(ids.includes(2951));
  assert.equal(ids.at(-1), 3796);
  assert.ok(ids.length <= 300);
});

test("compaction preserves sparse boundaries, current reading island and a disconnected empty tail", () => {
  const window = makeWindow();
  window.merge(page(1, 120));
  window.merge(page(2001, 70));
  window.merge(page(4001, 120));
  window.anchor = 2131;
  const items = window.bound(window.merge(page(5001, 0)));
  assert.equal(window.resume?.from, 4997);
  assert.equal(items[0]?.kind, "earlier");
  const ids: number[] = items.flatMap((item) => (item.kind === "entry" ? [item.entry.id] : []));
  assert.ok(ids.includes(2131));
  assert.ok(ids.includes(4596));
  assert.ok(ids.length <= 300);
  const gaps = items.flatMap((item) => (item.kind === "gap" ? [[item.after, item.upTo]] : []));
  assert.deepEqual(gaps, [
    [596, 2001],
    [2346, 4001],
    [4596, 4997],
  ]);
});
