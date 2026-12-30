import assert from "node:assert/strict";
import test from "node:test";
import {
  MARK_REFERENCE_LIMIT,
  ProjectId,
  type TreePage,
  type TreeQuery,
  type TreeRow,
} from "@eevee/protocol";
import {
  contextItems,
  cursorFor,
  dayGroups,
  filtersFor,
  joinPage,
  listHistory,
  matches,
  resultPairs,
  snippet,
  termsOf,
} from "./history.ts";
import * as historyLabelsModule from "./labels.ts";
import { applyMark, knownMarks, messageAt, observeMarks, shareMarks, toggleLink } from "./marks.ts";

function row(entryId: number, source: TreeRow["source"] = "user", preview = "preview"): TreeRow {
  return { entryId, source, at: new Date(2026, 11, 29, 16).getTime(), preview, marks: [] };
}
const page = (...rows: TreeRow[]): TreePage => ({
  conversationId: 1,
  older: false,
  newer: false,
  rows,
});

test("History validates URL filters; default search stays dialogue and tool/all scopes are explicit", () => {
  assert.equal(filtersFor({}).mode, "dialogue");
  assert.equal(filtersFor({ q: "a" }).mode, "dialogue");
  assert.equal(filtersFor({ q: "a", mode: "dialogue" }).mode, "dialogue");
  assert.equal(filtersFor({ q: "a", mode: "all" }).mode, "all");
  assert.equal(filtersFor({ q: "a", source: "user" }).mode, "dialogue");
  assert.equal(filtersFor({ q: "a", source: "assistant" }).mode, "dialogue");
  assert.equal(filtersFor({ source: "tool" }).mode, "all");
  assert.equal(filtersFor({ source: "tool" }).source, "tool");
  assert.equal(filtersFor({ source: "worker", mode: "dialogue" }).mode, "all");
  assert.equal(filtersFor({ source: "dispatch" }).source, undefined);
  assert.equal(filtersFor({ marked: "false" }).marked, undefined);
  assert.equal(filtersFor({ marked: "1" }).marked, true);
  assert.equal(filtersFor({ date: "2026-12-29" }).date, "2026-12-29");
  assert.equal(filtersFor({ date: "2026-19-wrong" }).date, undefined);
});

test("Dialogue paginates both message sources as one descending index without losing mixed replies or surfacing tool calls", async () => {
  const mixed = { ...row(3, "assistant"), tools: [{ name: "read", id: "a", preview: "path" }] };
  const read = async ({ source }: TreeQuery) =>
    source === "user" ? page(row(4), row(2)) : page(mixed, row(1, "assistant"), row(5, "tool"));
  const data = await listHistory(read, { mode: "dialogue", limit: 3 });
  assert.deepEqual(
    data.rows.map((item) => item.entryId),
    [4, 3, 2],
  );
  assert.equal(data.older, true);
  const pairs = resultPairs(data.rows, true);
  assert.equal(pairs[1]?.row, mixed);
  assert.equal(pairs[1]?.prompt?.entryId, 2);
  assert.equal(resultPairs(data.rows, false).length, 3);
  const all = page(row(1, "tool"), mixed);
  assert.equal(await listHistory(async () => all, { mode: "all" }), all);
  assert.equal(await listHistory(async () => all, { mode: "dialogue", query: "term" }), all);
});

test("Default text search queries dialogue once and leaves explicit tool or all scope untouched", async () => {
  const seen: TreeQuery[] = [];
  const read = async (query: TreeQuery): Promise<TreePage> => {
    seen.push(query);
    return query.mode === "all"
      ? page(row(14, "tool"), row(16, "assistant"))
      : page(row(16, "assistant"));
  };
  const dialogue = await listHistory(read, { ...filtersFor({ q: "needle" }), limit: 40 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.mode, "dialogue");
  assert.deepEqual(
    dialogue.rows.map((item) => item.entryId),
    [16],
  );

  seen.length = 0;
  const tools = await listHistory(read, {
    ...filtersFor({ q: "needle", source: "tool" }),
    limit: 40,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.mode, "all");
  assert.equal(seen[0]?.source, "tool");
  assert.equal(tools.rows[0]?.source, "tool");
});

test("Reading groups adjacent tools without consuming assistant text on the same entry", () => {
  const reply = {
    ...row(1, "assistant", "Visible text"),
    tools: [{ id: "a", name: "read", preview: "a" }],
  };
  const tool = { ...row(2, "tool"), tools: [{ id: "b", name: "bash", preview: "b" }] };
  const items = contextItems([reply, tool, row(3, "worker")]);
  assert.equal(items.length, 3);
  const first = items[0];
  assert.ok(first && !first.calls);
  assert.equal(first.row, reply);
  assert.deepEqual(
    items[1]?.calls?.map((x) => x.tool.id),
    ["a", "b"],
  );
});

test("Cursor pages preserve all rows of the same entry and never reuse around or an opposite cursor", () => {
  const current = page(row(7), row(5));
  assert.deepEqual(cursorFor({ around: 6, mode: "all" }, current, "older"), {
    mode: "all",
    before: 5,
  });
  assert.deepEqual(cursorFor({ before: 5, query: "test" }, current, "newer"), {
    query: "test",
    after: 7,
  });
  const older = joinPage(current, page(row(5), row(3, "worker"), row(3, "dispatch")), "older");
  assert.deepEqual(
    older.rows.map((x) => x.entryId),
    [7, 5, 3, 3],
  );
  assert.deepEqual(
    joinPage(older, page(row(9), row(7)), "newer").rows.map((x) => x.entryId),
    [9, 7, 5, 3, 3],
  );
});

test("Reading days change at local midnight and retain caller order", () => {
  const yesterday = { ...row(1), at: new Date(2026, 11, 28, 23, 59).getTime() };
  assert.deepEqual(
    dayGroups([row(3), row(2), yesterday]).map(({ day, rows }) => [day, rows.length]),
    [
      ["2026-12-29", 2],
      ["2026-12-28", 1],
    ],
  );
});

test("Snippet finds literal phrases, quotes and mark notes, without breaking surrogate pairs", () => {
  const terms = termsOf('"Quick fox" [a] [a]');
  assert.deepEqual(terms, ["quick fox", "[a]"]);
  assert.deepEqual(matches("Quick fox [a]", terms), [
    { start: 0, end: 9 },
    { start: 10, end: 13 },
  ]);
  const hit = { ...row(1), quote: "a Quick fox" };
  assert.equal(snippet(hit, terms), "a Quick fox");
  const marked = {
    ...row(1),
    marks: [
      { author: "user" as const, text: `${"😃".repeat(10)}[a]${"😃".repeat(10)}`, references: [] },
    ],
  };
  const text = snippet(marked, terms, 13);
  assert.match(text, /^….*\[a\].*…$/u);
  assert.ok(text.isWellFormed());
});

test("Only the exact matching message may be edited; removing my mark preserves Router notes and links", () => {
  const target = row(5);
  assert.equal(messageAt([row(4), row(5, "tool")], 5), undefined);
  assert.equal(messageAt([target], 5), target);
  const original = [{ author: "router" as const, text: "Router", references: [1] }];
  const next = applyMark(original, { entryId: 5, text: "  hi ", references: [2] });
  assert.deepEqual(next[0], { author: "user", text: "hi", references: [2] });
  assert.deepEqual(applyMark(next, { entryId: 5, remove: true }), original);
  const all = Array.from({ length: MARK_REFERENCE_LIMIT }, (_, i) => i + 20);
  assert.deepEqual(toggleLink(5, all, 2), all);
  assert.deepEqual(toggleLink(5, [], 5), []);
  assert.deepEqual(toggleLink(5, toggleLink(5, [], 2), 2), []);
});

test("Chat and History share successful changes, scoped to project and entry", () => {
  const id = ProjectId.parse("p-12345678-1234-4123-8123-123456789abc");
  const seen: number[] = [];
  const stop = observeMarks((change) => seen.push(change.entryId));
  shareMarks(id, 9, []);
  stop();
  shareMarks(id, 8, []);
  assert.deepEqual(knownMarks(id, 9), []);
  assert.equal(knownMarks(id, 7), undefined);
  assert.deepEqual(seen, [9]);
});

test("history Tool category filter uses Tool while narrative tool text stays natural Chinese", () => {
  const labels = Reflect.get(historyLabelsModule, "labels") as
    | {
        "zh-CN": {
          sources: Record<string, string>;
          toolCount: (n: number) => string;
          searchTool: string;
        };
        en: { sources: Record<string, string> };
      }
    | undefined;
  assert.ok(labels);
  const zh = labels["zh-CN"];
  assert.equal(zh.sources.tool, "Tool");
  assert.equal(labels.en.sources.tool, "Tool");
  assert.equal(zh.toolCount(3), "3 次工具调用");
  assert.match(zh.searchTool, /工具调用/);
  assert.equal(zh.sources.worker, "Worker");
  assert.equal(zh.sources.user, "你");
});
