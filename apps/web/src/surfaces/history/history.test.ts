import assert from "node:assert/strict";
import test from "node:test";
import { MARK_REFERENCE_LIMIT, ProjectId, type TreePage, type TreeRow } from "@eevee/protocol";
import {
  contextItems,
  cursorFor,
  dayGroups,
  destination,
  filtersFor,
  hitCount,
  joinPage,
  markPreview,
  matches,
  previewParts,
  resultDays,
  snippet,
  termsOf,
} from "./history.ts";
import * as historyLabelsModule from "./labels.ts";
import {
  knownMarks,
  markRequest,
  messageAt,
  observeMarks,
  personalMark,
  shareMarks,
  toggleLink,
} from "./marks.ts";

function row(entryId: number, source: TreeRow["source"] = "user", preview = "preview"): TreeRow {
  return { entryId, source, at: new Date(2026, 11, 29, 16).getTime(), preview, marks: [] };
}
const page = (...rows: TreeRow[]): TreePage => ({
  conversationId: 1,
  older: false,
  newer: false,
  rows,
});

test("History lists only messages unless explicitly finding images or tools", () => {
  for (const mode of [undefined, "dialogue", "messages", "all"])
    assert.equal(filtersFor({ mode, q: "word" }).mode, "messages");
  const images = filtersFor({
    mode: "images",
    source: "assistant",
    marked: "1",
    q: " word ",
    date: "2026-12-29",
  });
  assert.deepEqual(images, {
    mode: "images",
    source: "assistant",
    marked: true,
    query: "word",
    date: "2026-12-29",
  });
  assert.equal(filtersFor({ source: "user" }).source, "user");
  assert.equal(filtersFor({ source: "dispatch" }).source, undefined);
  assert.equal(filtersFor({ source: "tool" }).mode, "all");
  assert.equal(filtersFor({ source: "tool", marked: "1" }).marked, undefined);
  assert.equal(filtersFor({ date: "2026-19-wrong" }).date, undefined);
});

test("Turns use real IDs even when replies span pages, dates or filtered gaps", () => {
  const prompt = { ...row(2), turnEntryId: 2 };
  const replies = [3, 4].map((id) => ({
    ...row(id, "assistant"),
    turnEntryId: 2,
    promptPreview: "question",
  }));
  const newer = { ...row(5, "assistant"), turnEntryId: 1 };
  const yesterday = { ...row(1), turnEntryId: 1, at: new Date(2026, 11, 28, 23, 59).getTime() };
  const first = { ...page(newer, ...replies.toReversed()), older: true };
  assert.equal(hitCount(first), "3+");
  assert.equal(destination(first, newer, 1), "older");
  const joined = joinPage(first, page(prompt, yesterday), "older");
  assert.equal(hitCount(joined), "5");
  const groups = resultDays(joined.rows);
  assert.deepEqual(
    groups.map((d) => d.turns.map((t) => t.map((r) => r.entryId))),
    [[[5], [2, 3, 4]], [[1]]],
  );
  assert.deepEqual(
    resultDays([row(4, "assistant"), row(3)])[0]?.turns.map((t) => t.length),
    [1, 1],
  );
  assert.equal(destination(joined, newer, 1), prompt);
  assert.equal(destination(joined, prompt, -1), newer);
  assert.equal(destination(joined, yesterday, 1), undefined);
});

test("Multi-paragraph previews keep a recognizable lead without hiding later search hits", () => {
  const first =
    "先看最常读的地方：消息、工单和草稿都用标准霞鹜文楷。段落里夹着 English，整段跟着正文走。";
  const message = row(4, "assistant", `${first}\n\n第二段是标题。`);
  assert.equal(previewParts(message, []).body, `${first}…`);
  assert.match(previewParts(message, ["标题"]).body, /第二段是标题/);
  const heading = row(5, "assistant", `## 正文\n\n${first}`);
  assert.ok(previewParts(heading, []).body.includes(first));
  const code = row(6, "assistant", "代码示例\n\n```ts\nconst answer = 42;\n```");
  assert.match(previewParts(code, ["answer"]).body, /answer/);
});

test("Search shows late note hits on a narrow row without truncating the editable original", () => {
  const original = `${"不相关的开头。".repeat(110)}笔记线索${"另一段".repeat(100)}`;
  const slice = markPreview(original, ["笔记线索"]);
  assert.match(slice, /^….{0,12}笔记线索.*…$/u);
  assert.ok(original.length > 800);
});

test("Matching notes and quotes remain distinct from body text", () => {
  const message = {
    ...row(1, "user", "original"),
    quote: "from a quote",
    marks: [{ author: "user" as const, text: "from my note", references: [] }],
  };
  assert.equal(markPreview(message.marks[0]?.text ?? "", ["from"]), "from my note");
  assert.deepEqual(previewParts(message, ["from"]), {
    body: "original",
    quote: "from a quote",
  });
  assert.deepEqual(previewParts(message, ["original"]), {
    body: "original",
    quote: undefined,
  });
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
  const next = markRequest(5, personalMark(original), { text: "  hi ", references: [2] });
  assert.deepEqual(next, { entryId: 5, expected: null, text: "hi", references: [2] });
  assert.equal(original[0]?.text, "Router");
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

test("History identifies sources consistently in both locales", () => {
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
  assert.equal(zh.sources.tool, "工具");
  assert.equal(labels.en.sources.tool, "Tools");
  assert.equal(zh.toolCount(3), "3 次工具调用");
  assert.match(zh.searchTool, /工具调用/);
  assert.equal(zh.sources.worker, "Worker");
  assert.equal(zh.sources.user, "User");
});
