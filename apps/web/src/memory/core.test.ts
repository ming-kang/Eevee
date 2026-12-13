import assert from "node:assert/strict";
import { test } from "node:test";
import { MEMORY_SOURCES as PROTOCOL_MEMORY_SOURCES } from "@eevee/protocol";
import {
  EMPTY_SEARCH,
  highlightParts,
  isReadyKind,
  MEMORY_SOURCES,
  memoryNotice,
  needsRefresh,
  nodeKind,
  searchQuery,
  spanLabel,
  toggleSource,
  viewLine,
} from "./core.ts";

const hits = (text: string, start: number, matches: [number, number][]) =>
  highlightParts(text, start, matches)
    .filter((part) => part.hit)
    .map((part) => part.text);

test("highlights follow UTF-16 offsets relative to the snippet", () => {
  const leaf = "前情：我们决定使用 SQLite WAL 存储。";
  const snippetStart = 3;
  const snippet = leaf.slice(snippetStart);
  const at = leaf.indexOf("SQLite");
  assert.deepEqual(hits(snippet, snippetStart, [[at, at + 6]]), ["SQLite"]);
  assert.deepEqual(
    highlightParts(snippet, snippetStart, [[at, at + 6]])
      .map((part) => part.text)
      .join(""),
    snippet,
  );
});

test("highlights never split a surrogate pair and clip to the snippet", () => {
  const text = "图表 📈 已更新 𠀋 字";
  const chart = text.indexOf("📈");
  assert.deepEqual(hits(text, 0, [[chart + 1, chart + 2]]), ["📈"]);
  const rare = text.indexOf("𠀋");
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

test("the status notice names a rebuild, a missing Dreamer, or a failure", () => {
  const base = { ready: true, leafCount: 4, active: true, inFlight: 0, pending: 0, failed: 0 };
  assert.equal(memoryNotice(base), undefined);
  assert.equal(memoryNotice({ ...base, ready: false }), "rebuilding");
  assert.equal(memoryNotice({ ...base, active: false, pending: 2 }), "no-dreamer");
  assert.equal(memoryNotice({ ...base, failed: 1 }), "failing");
  assert.equal(memoryNotice({ ...base, lastError: "2+1: empty" }), "failing");
});

test("nodes and view lines expose their kind and span", () => {
  assert.equal(nodeKind({ state: "ready", form: "summary" }), "summary");
  assert.equal(nodeKind({ state: "ready" }), "raw");
  assert.equal(nodeKind({ state: "blocked" }), "blocked");
  assert.deepEqual(spanLabel("8+4"), { label: "8+4", start: 8, size: 4 });
  assert.deepEqual(spanLabel("12"), { label: "12+1", start: 12, size: 1 });
  assert.equal(spanLabel("x+1"), undefined);
  assert.deepEqual(viewLine("8+2 12-01 17:05–17:30 | tk-1 [review] 实现基线 | 备注"), {
    span: { label: "8+2", start: 8, size: 2 },
    head: "8+2 12-01 17:05–17:30",
    text: "tk-1 [review] 实现基线 | 备注",
  });
  assert.deepEqual(viewLine("Open Tickets: none"), { head: "Open Tickets: none", text: "" });
});

test("search forms become queries without empty filters", () => {
  assert.deepEqual(searchQuery(EMPTY_SEARCH), {});
  assert.deepEqual(
    searchQuery(
      {
        query: "  时延 ",
        sources: ["report", "user"],
        ticketId: " tk-aaaa1111 ",
        since: "2026-12-01",
        until: "",
        order: "oldest",
      },
      20,
    ),
    {
      query: "时延",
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
  assert.deepEqual(toggleSource(["inbox", "user"], "inbox"), ["user"]);
  assert.deepEqual(
    searchQuery({ ...EMPTY_SEARCH, sources: ["user", "assistant", "inbox", "report"] }),
    {},
  );
});

test("MEMORY_SOURCES re-exports the protocol source list", () => {
  assert.equal(MEMORY_SOURCES, PROTOCOL_MEMORY_SOURCES);
  assert.deepEqual(MEMORY_SOURCES, ["user", "assistant", "inbox", "report"]);
});

test("needsRefresh freezes ready branches only after all loaded children are ready", () => {
  assert.equal(isReadyKind("raw"), true);
  assert.equal(isReadyKind("concat"), true);
  assert.equal(isReadyKind("summary"), true);
  assert.equal(isReadyKind("pending"), false);
  assert.equal(isReadyKind("blocked"), false);
  assert.equal(isReadyKind(undefined), false);

  const readyChildren = [{ state: "ready" as const }, { state: "ready" as const }];
  const mixedChildren = [{ state: "ready" as const }, { state: "pending" as const }];
  const blockedChildren = [{ state: "blocked" as const }, { state: "ready" as const }];

  assert.equal(needsRefresh("summary", undefined), true);
  assert.equal(needsRefresh("concat", undefined), true);
  assert.equal(needsRefresh("pending", undefined), true);
  assert.equal(needsRefresh(undefined, undefined), true);

  assert.equal(needsRefresh("raw", readyChildren), false);
  assert.equal(needsRefresh("concat", readyChildren), false);
  assert.equal(needsRefresh("summary", readyChildren), false);

  assert.equal(needsRefresh("summary", mixedChildren), true);
  assert.equal(needsRefresh("concat", blockedChildren), true);
  assert.equal(needsRefresh("pending", readyChildren), true);
  assert.equal(needsRefresh("blocked", readyChildren), true);
  assert.equal(needsRefresh(undefined, readyChildren), true);
});
