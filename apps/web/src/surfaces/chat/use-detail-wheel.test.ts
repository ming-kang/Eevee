import assert from "node:assert/strict";
import test from "node:test";
import { detailWheel } from "./use-detail-wheel.ts";

function fixture() {
  const inner = {
    scrollHeight: 500,
    clientHeight: 100,
    scrollTop: 390,
    closest: () => inner,
    getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 100 }),
  };
  const group = { scrollHeight: 900, clientHeight: 300, scrollTop: 0, contains: () => true };
  const wheel = detailWheel(group as unknown as HTMLElement);
  function step(timeStamp: number, deltaY: number, options: Partial<WheelEvent> = {}) {
    let prevented = false;
    wheel({
      timeStamp,
      deltaY,
      clientX: 10,
      clientY: 10,
      target: inner,
      cancelable: true,
      preventDefault: () => {
        prevented = true;
      },
      ...options,
    } as unknown as WheelEvent);
    return prevented;
  }
  return { inner, group, step };
}

test("a new gesture immediately after the idle threshold hands off at the boundary", () => {
  const { inner, group, step } = fixture();
  assert.ok(step(100, 10));
  assert.ok(step(260, 30));
  assert.equal(inner.scrollTop, 400);
  assert.equal(group.scrollTop, 30);
});

test("momentum stays in the detail and a reversal can scroll it back", () => {
  const { inner, group, step } = fixture();
  assert.ok(step(100, 10));
  assert.ok(step(170, 40));
  assert.ok(step(220, -20));
  assert.equal(inner.scrollTop, 380);
  assert.equal(group.scrollTop, 0);
});

test("native, consumed, modified and selection wheels never scroll twice", () => {
  const { inner, group, step } = fixture();
  for (const options of [
    { cancelable: false },
    { defaultPrevented: true },
    { ctrlKey: true },
    { altKey: true },
    { shiftKey: true },
    { metaKey: true },
    { buttons: 1 },
  ]) {
    assert.equal(step(100, -50, options), false);
  }
  assert.equal(inner.scrollTop, 390);
  assert.equal(group.scrollTop, 0);
});

test("short details pass through and scrolling a group does not catch the next detail", () => {
  const { inner, group, step } = fixture();
  inner.scrollHeight = inner.clientHeight;
  inner.scrollTop = 0;
  assert.ok(step(100, 3, { deltaMode: 1 }));
  assert.equal(group.scrollTop, 48);
  inner.scrollHeight = 500;
  assert.ok(step(120, 30));
  assert.equal(group.scrollTop, 78);
  assert.equal(inner.scrollTop, 0);
});

test("page units use the chosen scrollport even with no surrounding group", () => {
  const { inner, group, step } = fixture();
  group.clientHeight = group.scrollHeight = 0;
  assert.ok(step(100, -1, { deltaMode: 2 }));
  assert.equal(inner.scrollTop, 290);
});

test("outside the detail the full delta goes to the group and then to the transcript", () => {
  const { inner, group, step } = fixture();
  assert.ok(step(100, 310, { clientX: 120 }));
  assert.equal(group.scrollTop, 310);
  assert.equal(inner.scrollTop, 390);
  group.scrollTop = 600;
  assert.equal(step(300, 36, { clientX: 120 }), false);
});
