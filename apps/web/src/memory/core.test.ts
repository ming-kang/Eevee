import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EMPTY_SEARCH,
  highlightParts,
  isReadyKind,
  memoryNotice,
  needsRefresh,
  searchQuery,
  spanLabel,
  toggleSource,
  viewLine,
} from "./core.ts";

const hits = (text: string, start: number, matches: [number, number][]) =>
  highlightParts(text, start, matches)
    .filter((part) => part.hit)
    .map((part) => part.text);

test("highlights follow UTF-16 offsets, never split surrogate pairs, and clip to the snippet", () => {
  const leaf = "前情：我们决定使用 SQLite WAL 存储。";
  const start = 3;
  const snippet = leaf.slice(start);
  const at = leaf.indexOf("SQLite");
  assert.deepEqual(hits(snippet, start, [[at, at + 6]]), ["SQLite"]);
  const text = "图表 📈 已更新 𠀋 字";
  const chart = text.indexOf("📈");
  const rare = text.indexOf("𠀋");
  assert.deepEqual(hits(text, 0, [[chart + 1, chart + 2]]), ["📈"]);
  assert.deepEqual(hits(text, 0, [[rare, rare + 1]]), ["𠀋"]);
  assert.deepEqual(hits(text, 10, [[0, 12]]), ["图表"]);
  assert.deepEqual(hits(text, 0, [[100, 120]]), []);
  assert.deepEqual(
    hits(text, 0, [
      [3, 5],
      [0, 2],
    ]),
    ["图表", "📈"],
  );
});

test("status notice names a rebuild, a missing Dreamer, or a failure", () => {
  const base = { ready: true, leafCount: 4, active: true, inFlight: 0, pending: 0, failed: 0 };
  assert.equal(memoryNotice({ ...base, active: false, pending: 2 }), "no-dreamer");
  assert.equal(memoryNotice({ ...base, failed: 1 }), "failing");
});

test("nodes/view lines expose kind and span; search forms become queries without empty filters", () => {
  assert.deepEqual(spanLabel("8+4"), { label: "8+4", start: 8, size: 4 });
  assert.deepEqual(spanLabel("12"), { label: "12+1", start: 12, size: 1 });
  assert.deepEqual(viewLine("8+2 12-01 17:05–17:30 | tk-1 [review] Note | remark"), {
    span: { label: "8+2", start: 8, size: 2 },
    head: "8+2 12-01 17:05–17:30",
    text: "tk-1 [review] Note | remark",
  });
  assert.deepEqual(searchQuery(EMPTY_SEARCH), {});
  assert.deepEqual(
    searchQuery(
      {
        query: "  test ",
        sources: ["report", "user"],
        ticketId: " tk-aaaa1111 ",
        since: "2026-12-01",
        until: "",
        order: "oldest",
      },
      20,
    ),
    {
      query: "test",
      sources: ["user", "report"],
      ticketId: "tk-aaaa1111",
      since: "2026-12-01",
      order: "oldest",
      cursor: 20,
    },
  );
  assert.deepEqual(searchQuery({ ...EMPTY_SEARCH, sources: toggleSource([], "inbox") }), {
    sources: ["inbox"],
  });
});

test("needsRefresh freezes ready branches only after all loaded children are ready (table-driven)", () => {
  const ready = [{ state: "ready" as const }, { state: "ready" as const }];
  const mixed = [{ state: "ready" as const }, { state: "pending" as const }];
  const blocked = [{ state: "blocked" as const }, { state: "ready" as const }];
  const cases: [Parameters<typeof isReadyKind>[0], boolean][] = [
    ["raw", true],
    ["concat", true],
    ["summary", true],
    ["pending", false],
    ["blocked", false],
    [undefined, false],
  ];
  for (const [kind, expected] of cases) assert.equal(isReadyKind(kind), expected, String(kind));
  type Children = NonNullable<Parameters<typeof needsRefresh>[1]>;
  const refresh: [Parameters<typeof needsRefresh>[0], Children | undefined, boolean][] = [
    ["summary", undefined, true],
    ["concat", undefined, true],
    ["pending", undefined, true],
    [undefined, undefined, true],
    ["raw", ready, false],
    ["concat", ready, false],
    ["summary", ready, false],
    ["summary", mixed, true],
    ["concat", blocked, true],
    ["pending", ready, true],
    ["blocked", ready, true],
    [undefined, ready, true],
  ];
  for (const [kind, children, expected] of refresh)
    assert.equal(needsRefresh(kind, children), expected, `${String(kind)}/${children?.length}`);
});
