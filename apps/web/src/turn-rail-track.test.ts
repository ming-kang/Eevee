import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { RouterTurnsPage } from "@eevee/protocol";
import { loadedTurnStart, loadTurnWindow, turnForEntry, turnScale } from "./turn-rail-track.ts";

test("the rail covers every ordinal once with bounded ticks and usable end targets", () => {
  for (const total of [4, 7, 29, 40, 41, 42, 5000, 30000]) {
    for (const height of [160, 239, 618, 750, 1500]) {
      const scale = turnScale(total, height);
      assert.ok(scale.ticks.length <= 41);
      assert.ok(scale.height <= height - 32);
      assert.equal(scale.at(-10), 0);
      assert.equal(scale.at(16), 0);
      assert.equal(scale.at(scale.height - 16), total - 1);
      assert.equal(scale.at(scale.height + 10), total - 1);
      let turn = 0;
      for (const tick of scale.ticks) {
        assert.equal(tick.start, turn);
        assert.ok(tick.end >= tick.start);
        for (; turn <= tick.end; turn++) {
          assert.equal(scale.tick(turn), tick.index);
          const target = scale.at(scale.offset(turn));
          assert.equal(scale.tick(target), tick.index);
          if (!scale.dense) assert.equal(target, turn);
        }
      }
      assert.equal(turn, total);
    }
  }
});

test("dense dragging is monotone and the keyboard can refine or cross the full range", () => {
  const scale = turnScale(5000, 720);
  const middle = scale.at(scale.height / 2);
  assert.equal(middle, 2500);
  for (let i = 1; i < scale.height; i++) assert.ok(scale.at(i) >= scale.at(i - 1));
  assert.equal(scale.step("ArrowDown", middle), 2501);
  assert.equal(scale.step("ArrowUp", middle), 2499);
  assert.equal(scale.step("Home", middle), 0);
  assert.equal(scale.step("End", middle), 4999);
  assert.equal(scale.step("PageUp", 1), 0);
  assert.equal(scale.step("PageDown", 4998), 4999);
  assert.equal(scale.step("Tab", 4998), undefined);
});

const page: RouterTurnsPage = {
  conversationId: 2,
  through: 1_000_000,
  firstEntryId: 13,
  total: 5000,
  focus: 2998,
  rows: [
    { turn: 2997, entryId: 78900, at: 400, preview: "A" },
    { turn: 2998, entryId: 78901, at: 401, preview: "B" },
    { turn: 2999, entryId: 99412, at: 402, preview: "C" },
  ],
};

test("prepending history never changes a turn; unloaded gaps do not extrapolate sparse entry IDs", () => {
  assert.equal(turnForEntry(page, 78901), 2998);
  assert.equal(turnForEntry(page, 92000), 2998);
  assert.equal(turnForEntry(page, 78900), 2997);
  assert.equal(turnForEntry(page, 99412), 2999);
  assert.equal(turnForEntry(page, 99413), undefined);
  assert.equal(turnForEntry(page, 78899), undefined);
  const earlier = {
    ...page,
    rows: [{ turn: 2996, entryId: 62215, at: 399, preview: "Z" }, ...page.rows],
  };
  for (const id of [78900, 78901, 92000, 99412])
    assert.equal(turnForEntry(earlier, id), turnForEntry(page, id));
  assert.equal(turnForEntry({ ...page, total: 3000 }, 500000), 2999);
  assert.equal(turnForEntry({ ...page, total: 3000 }, page.through + 1), undefined);
});

test("continuous scroll tracks every loaded user past the preview window, but never counts across gaps", () => {
  const end = { ...page, total: 3000 };
  assert.equal(loadedTurnStart(end, 99412, 25), 2975);
  assert.equal(loadedTurnStart(end, 99412, 55), 2945);
  assert.equal(loadedTurnStart(end, 99412, undefined), undefined);
  assert.equal(loadedTurnStart(end, 99413, 55), undefined);
  assert.equal(loadedTurnStart(page, 99412, 55), undefined);
  assert.equal(loadedTurnStart(end, 99412, 3100), undefined);
});

test("scrubbing coalesces requests, aborts on replacement, and ignores stale successes and failures", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: AbortSignal[] = [];
  const rendered: (number | null | undefined)[] = [];
  const late = Promise.withResolvers<RouterTurnsPage>();
  const request = (reply: Promise<RouterTurnsPage>, delay: number) =>
    loadTurnWindow(
      (signal) => {
        calls.push(signal);
        return reply;
      },
      (window) => rendered.push(window?.focus),
      delay,
    );
  for (let i = 0; i < 200; i++) {
    const cancel = request(late.promise, 130);
    t.mock.timers.tick(5);
    cancel();
  }
  assert.equal(calls.length, 0);
  const cancel = request(late.promise, 130);
  t.mock.timers.tick(130);
  assert.equal(calls.length, 1);
  cancel();
  assert.equal(calls[0]?.aborted, true);
  request(Promise.resolve(page), 0);
  t.mock.timers.tick(0);
  await setImmediate();
  late.resolve({ ...page, focus: 177 });
  await setImmediate();
  assert.deepEqual(rendered, [2998]);
  const failure = Promise.withResolvers<RouterTurnsPage>();
  const hide = request(failure.promise, 0);
  t.mock.timers.tick(0);
  hide();
  failure.reject(new Error("cancelled"));
  await setImmediate();
  assert.deepEqual(rendered, [2998]);
});
