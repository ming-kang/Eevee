import assert from "node:assert/strict";
import test from "node:test";
import { scrollEdges } from "./scroll-fade.ts";

test("no fade on hidden or non-overflowing content, even with rounding or overscroll", () => {
  for (const clientHeight of [0, 99, 100, 120]) {
    assert.deepEqual(scrollEdges({ clientHeight, scrollHeight: 100, scrollTop: 2 }), {
      overflow: false,
      above: false,
      below: false,
    });
  }
});

test("fade only the edges with content beyond them", () => {
  const at = (scrollTop: number) => scrollEdges({ clientHeight: 60, scrollHeight: 100, scrollTop });
  for (const top of [-2, 0, 0.5]) {
    assert.deepEqual(at(top), { overflow: true, above: false, below: true });
  }
  assert.deepEqual(at(20), { overflow: true, above: true, below: true });
  for (const bottom of [39.5, 40, 42]) {
    assert.deepEqual(at(bottom), { overflow: true, above: true, below: false });
  }
});
