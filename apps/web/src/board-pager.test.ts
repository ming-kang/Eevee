import assert from "node:assert/strict";
import { test } from "node:test";
import { boardPages, paginateSlice, paginationItems } from "./board-pager.ts";

const items = Array.from({ length: 31 }, (_, index) => index + 1);

test("page bounds use inclusive ranges and never produce a page zero", () => {
  assert.deepEqual(paginateSlice([], 5, 15), { page: 1, pageCount: 1, items: [], from: 0, to: 0 });
  assert.deepEqual(paginateSlice(items, -1, 15), {
    page: 1,
    pageCount: 3,
    items: items.slice(0, 15),
    from: 1,
    to: 15,
  });
  assert.deepEqual(paginateSlice(items, 4, 15), {
    page: 3,
    pageCount: 3,
    items: [31],
    from: 31,
    to: 31,
  });
});

test("closing or reopening the lone ticket on a last page falls back to the preceding page", () => {
  const before = paginateSlice(items, 3, 15);
  const after = paginateSlice(items.slice(0, -1), before.page, 15);
  assert.deepEqual(after, { page: 2, pageCount: 2, items: items.slice(15, 30), from: 16, to: 30 });
});

test("a history page reserves the missing rows until the requested slice arrives", () => {
  assert.deepEqual(paginateSlice(items, 3, 15, 80), {
    page: 3,
    pageCount: 6,
    items: [31],
    from: 31,
    to: 45,
  });
  assert.deepEqual(paginateSlice(items, 6, 15, 80), {
    page: 6,
    pageCount: 6,
    items: [],
    from: 76,
    to: 80,
  });
});

test("page size defaults to 15 and changing it resets both groups", () => {
  assert.deepEqual(boardPages(), { size: 15, open: 1, closed: 1 });
  assert.deepEqual(boardPages(10), { size: 10, open: 1, closed: 1 });
  assert.deepEqual(boardPages(30), { size: 30, open: 1, closed: 1 });
  assert.deepEqual(boardPages(0), boardPages());
});

test("narrow footers keep at most three numbers, with real ellipses between distant pages", () => {
  assert.deepEqual(paginationItems(1, 3, true), [1, 2, 3]);
  assert.deepEqual(paginationItems(1, 12, true), [1, 2, "ellipsis", 12]);
  assert.deepEqual(paginationItems(5, 12, true), [1, "ellipsis", 5, "ellipsis", 12]);
  assert.deepEqual(paginationItems(12, 12, true), [1, "ellipsis", 11, 12]);
});

test("pagination retains both ends, the current page and reachable neighbors", () => {
  assert.deepEqual(paginationItems(1, 1), [1]);
  assert.deepEqual(paginationItems(4, 7), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(paginationItems(1, 12), [1, 2, 3, 4, 5, "ellipsis", 12]);
  assert.deepEqual(paginationItems(5, 12), [1, "ellipsis", 4, 5, 6, "ellipsis", 12]);
  assert.deepEqual(paginationItems(12, 12), [1, "ellipsis", 8, 9, 10, 11, 12]);
});
