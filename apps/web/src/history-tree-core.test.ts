import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MARK_REFERENCE_LIMIT,
  QuestionId,
  TicketId,
  type TreePage,
  type TreeRow,
  WorkerId,
} from "@eevee/protocol";
import {
  appendEarlier,
  canLink,
  editMark,
  findToolRow,
  formatTreeDate,
  HISTORY_PAGE_LIMIT,
  historyBodyText,
  historyContext,
  historyDayViews,
  historyRequest,
  historyResult,
  historyScrollTop,
  historyTarget,
  keyedRows,
  latestQuery,
  markEdits,
  moveTreeSelection,
  openContext,
  pageQuery,
  requestToQuery,
  requiresFullRecord,
  searchQuery,
  supplementQuery,
  toggleReference,
  toolsForRow,
  treeDays,
  treeFocus,
  treePreview,
  treeSelection,
} from "./history-tree-core.ts";
import { reduceTranscript, silenceBackgroundCoordination } from "./transcript.ts";
import { focusRowKey } from "./transcript-targets.ts";

function row(entryId: number, day = "2026-07-01", source: TreeRow["source"] = "user"): TreeRow {
  return {
    entryId,
    at: new Date(`${day}T00:00:00`).getTime(),
    preview: "Request",
    source,
    marks: [],
  };
}

test("mark drafts follow their target, not the most recently visible history editor", () => {
  const a = row(42);
  const b = row(63);
  const edits = markEdits({ entries: new Map() }, { type: "open", row: a });
  const draft = { ...toggleReference(editMark(a), b), text: "note A" };
  const writing = markEdits(edits, { type: "change", draft });
  const parked = markEdits(writing, { type: "resume" });
  assert.equal(parked.active, undefined);
  const other = markEdits(parked, { type: "open", row: b });
  assert.equal(other.active, 63);
  assert.deepEqual(other.entries.get(63)?.draft, editMark(b));
  const resumed = markEdits(other, { type: "open", row: a });
  assert.deepEqual(resumed.entries.get(42)?.draft, draft);
  const saving = markEdits(resumed, { type: "saving", draft });
  const switched = markEdits(saving, { type: "open", row: b });
  const noteB = { ...editMark(b), text: "note B" };
  const editing = markEdits(switched, { type: "change", draft: noteB });
  const failed = markEdits(editing, { type: "failed", draft, error: { text: "Retry" } });
  assert.equal(failed.entries.get(63)?.error, undefined);
  assert.equal(failed.entries.get(42)?.error?.text, "Retry");
  const saved = markEdits(editing, { type: "close", draft });
  assert.equal(saved.active, 63);
  assert.equal(saved.entries.has(42), false);
  assert.equal(saved.entries.get(63)?.draft, noteB);
  assert.equal(markEdits(saved, { type: "resume", entryId: 42 }).active, undefined);
  assert.equal(markEdits(editing, { type: "resume", entryId: 42 }).active, 42);
});

test("dispatch has no transcript message; notices, tasks and questions still have Router anchors", () => {
  const ticketId = TicketId.from(3);
  const workerId = WorkerId.from(81);
  const dispatch = { ...row(88, undefined, "dispatch"), ticketId, workerId };
  assert.deepEqual(treeFocus(dispatch, 1), { kind: "ticket", ticketId, workerId });
  assert.equal(treeFocus(row(88, undefined, "dispatch"), 1), undefined);
  for (const source of ["worker", "reply", "task"] as const) {
    assert.deepEqual(treeFocus({ ...dispatch, source }, 1), {
      kind: "message",
      key: "88:0",
      conversationId: 1,
    });
  }
});

test("a history row leads with the user's words and reveals only relevant context", () => {
  const message = row(14);
  message.quote = "You were reading the guide";
  message.marks.push({ author: "router", text: "Important decision", references: [] });
  assert.deepEqual(historyContext(message, false, ""), { quote: false, marks: false });
  assert.deepEqual(historyContext(message, true, ""), { quote: false, marks: true });
  assert.deepEqual(historyContext(message, false, "GUIDE"), { quote: true, marks: false });
  assert.deepEqual(historyContext(message, false, "guide decision"), { quote: true, marks: true });
  assert.equal(historyContext({ ...message, preview: "" }, false, "").quote, true);
});

test("history groups consecutive rows by local day in order", () => {
  const rows = [row(21, "2026-07-02"), row(20, "2026-07-02"), row(19), row(10, "2026-06-30")];
  const days = treeDays(rows);
  assert.deepEqual(
    days.map(({ date, items }) => [date, items.map((item) => item.entryId)]),
    [
      ["2026-07-02", [21, 20]],
      ["2026-07-01", [19]],
      ["2026-06-30", [10]],
    ],
  );
  assert.equal(treeSelection(days[1]?.items ?? [], 19)?.entryId, 19);
  assert.equal(treeSelection([], 19), undefined);
});

test("keyboard movement wraps or clamps to the visible bounds", () => {
  const rows = [row(3), row(2), row(1)];
  assert.equal(moveTreeSelection(rows, undefined, 1)?.entryId, 3);
  assert.equal(moveTreeSelection(rows, rows[0], -1)?.entryId, 3);
  assert.equal(moveTreeSelection(rows, rows[1], 1)?.entryId, 1);
  assert.equal(moveTreeSelection(rows, rows[2], 1)?.entryId, 1);
  assert.equal(moveTreeSelection([], undefined, 1), undefined);
});

test("keyboard navigation can select the answer immediately after each question", () => {
  const rows = [row(24, undefined, "assistant"), row(22), row(18, undefined, "assistant"), row(17)];
  const ordered = historyDayViews(rows, { mode: "dialogue" }).flatMap((day) => day.ordered);
  assert.deepEqual(
    ordered.map((item) => item.entryId),
    [17, 18, 22, 24],
  );
  for (const item of ordered) assert.equal(treeSelection(ordered, item.entryId), item);
});

test("the history tree can select identical replies in one notice individually", () => {
  const first = { ...row(9, undefined, "reply"), workerId: WorkerId.from(2) };
  const second = { ...first, workerId: WorkerId.from(3) };
  assert.equal(treeSelection([first, second, row(8)], 9, second.workerId), second);
});

test("Tree pagination keeps filters and replaces cursors with a bounded page size", () => {
  const page: TreePage = { conversationId: 1, older: true, newer: true, rows: [row(25), row(17)] };
  const filters = {
    mode: "all",
    source: "user",
    marked: true,
    date: "2026-07",
    query: "find",
    limit: HISTORY_PAGE_LIMIT,
  } as const;
  const older = pageQuery({ ...filters, around: 20, after: 30 }, page, "older");
  assert.deepEqual(older, { ...filters, before: 17 });
  assert.deepEqual(pageQuery(older, page, "newer"), { ...filters, after: 25 });
  assert.deepEqual(latestQuery({ ...older, around: 17, before: 17 }), filters);
});

test("clearing a search shows the unfiltered first page in the same month and mode", () => {
  const filters = {
    mode: "dialogue",
    marked: true,
    date: "2026-12",
    limit: HISTORY_PAGE_LIMIT,
  } as const;
  assert.deepEqual(latestQuery({ ...filters, query: "decision", before: 42 }, ""), filters);
});

test("locating a request clears stale filters and chooses a mode that contains the target", () => {
  assert.deepEqual(requestToQuery({ around: 12, toolCallId: "call-9" }), {
    mode: "all",
    limit: HISTORY_PAGE_LIMIT,
    around: 12,
  });
  assert.deepEqual(requestToQuery({ mode: "dialogue", around: 12 }), {
    mode: "dialogue",
    limit: HISTORY_PAGE_LIMIT,
    around: 12,
  });
  assert.deepEqual(requestToQuery({ editEntryId: 8 }), {
    mode: "all",
    limit: HISTORY_PAGE_LIMIT,
    around: 8,
  });
  assert.deepEqual(requestToQuery({ search: " needle " }), {
    mode: "all",
    limit: HISTORY_PAGE_LIMIT,
    query: "needle",
  });
  assert.deepEqual(requestToQuery({ summaryEntryId: 7 }), {
    mode: "all",
    around: 7,
    limit: HISTORY_PAGE_LIMIT,
  });
});

test("locating a tool call finds either multi-tool summaries or single tool rows", () => {
  const multi = {
    ...row(10, undefined, "assistant"),
    tools: [
      { id: "call-a", name: "read", preview: "a.ts" },
      { id: "call-b", name: "bash", preview: "npm test" },
    ],
  };
  assert.equal(findToolRow([row(9), multi], "call-b"), multi);
  assert.equal(findToolRow([multi], "missing"), undefined);
  const single = { ...row(11, undefined, "tool"), toolCallId: "call-c" };
  assert.equal(findToolRow([single], "call-c"), single);
});

test("locating a tool call checks both entryId and callId when callId is reused", () => {
  const earlier = { ...row(20, undefined, "tool"), toolCallId: "shared-call" };
  const later = {
    ...row(40, undefined, "assistant"),
    toolCallId: "shared-call",
    tools: [{ id: "shared-call", name: "history", preview: "turns" }],
  };
  assert.equal(findToolRow([later, earlier], "shared-call"), later);
  assert.equal(findToolRow([later, earlier], "shared-call", 20), earlier);
  assert.equal(findToolRow([later, earlier], "shared-call", 40), later);
  assert.equal(findToolRow([earlier], "shared-call", 40), undefined);
  assert.equal(findToolRow([later], "other-call", 40), undefined);
});

test("matching fragments from different turns never become a question and answer", () => {
  const rows = [row(82, "2026-07-01", "assistant"), row(12)];
  const [day] = historyDayViews(rows, { mode: "dialogue", query: "margin" });
  assert.ok(day?.items.every((item) => item.kind === "result"));
  assert.deepEqual(day?.ordered, rows);
  const [unfiltered] = historyDayViews(rows, { mode: "dialogue" });
  assert.deepEqual(unfiltered?.ordered, rows.toReversed());
});

test("browse flows across days, merging only adjacent tools between messages", () => {
  const call = (id: string) => ({ id, name: "read", preview: id });
  const rows = [
    row(21, "2026-07-02", "assistant"),
    row(20, "2026-07-02"),
    row(18, undefined, "assistant"),
    { ...row(17, undefined, "tool"), tools: [call("b"), call("c")] },
    { ...row(15, undefined, "assistant"), tools: [call("a")] },
    row(13),
    row(12),
  ];
  for (const mode of ["all", "dialogue"] as const) {
    const days = historyDayViews(rows, { mode });
    assert.deepEqual(
      days.map((day) => day.date),
      ["2026-07-01", "2026-07-02"],
    );
    assert.deepEqual(
      days.flatMap((day) => day.ordered).map((r) => r.entryId),
      [12, 13, 15, 17, 18, 20, 21],
    );
    const items = days.flatMap((day) => day.items);
    assert.deepEqual(
      items.map((item) => item.kind),
      ["message", "message", "message", "work", "message", "message", "message"],
    );
    const work = items[3];
    assert.ok(work?.kind === "work");
    assert.deepEqual(
      work.calls.map(({ row, tool }) => [row.entryId, tool.id]),
      [
        [15, "a"],
        [17, "b"],
        [17, "c"],
      ],
    );
  }
});

test("earlier pages deduplicate entire entries, retain batched notices and anchor the old content", () => {
  const first = { ...row(9, undefined, "reply"), workerId: WorkerId.from(2) };
  const second = { ...first, workerId: WorkerId.from(3) };
  const page = { rows: [row(10), first, second], older: true, newer: false, conversationId: 1 };
  const earlier = { ...page, older: false, newer: true, rows: [first, second, row(7), row(6)] };
  const merged = appendEarlier(page, earlier);
  assert.deepEqual(merged, { ...page, rows: [...page.rows, row(7), row(6)], older: false });
  assert.equal(pageQuery({ mode: "all" }, merged, "older").before, 6);
  assert.equal(pageQuery({ mode: "all" }, merged, "newer").after, 10);
  assert.equal(historyScrollTop({ top: 35, height: 410 }, 695), 320);
  assert.equal(historyScrollTop({ top: 0, height: 410 }, 695), 285);
});

test("all records use compact activities; filtered rows stay results, with one target per tool hit", () => {
  const sources = ["dispatch", "reply", "worker", "question", "task", "compaction"] as const;
  const rows = sources.map((source, i) => row(20 - i, undefined, source));
  assert.ok(
    historyDayViews(rows, { mode: "all" })[0]?.items.every((item) => item.kind === "activity"),
  );
  for (const filter of [
    { date: "2026-07" },
    { query: "find" },
    { marked: true },
    { source: "assistant" },
  ] as const)
    assert.ok(historyDayViews(rows, filter)[0]?.items.every((item) => item.kind === "result"));
  const hit = {
    ...row(42, undefined, "tool"),
    tools: [
      { id: "a", name: "read", preview: `${"x".repeat(100)}needle` },
      { id: "b", name: "read", preview: "needle" },
    ],
  };
  const result = historyResult(hit, "needle");
  assert.match(result.snippet, /needle/);
  assert.ok(result.snippet.length < 80);
  assert.equal(result.target.toolCallId, "a");
  assert.ok(
    requiresFullRecord("tool") && requiresFullRecord("worker") && requiresFullRecord("compaction"),
  );
  assert.equal(requiresFullRecord("assistant"), false);
});

test("keyed rows keep duplicate exchange rows distinct without index keys", () => {
  const a = { ...row(9, undefined, "reply"), workerId: WorkerId.from(2) };
  const b = { ...a };
  assert.notEqual(keyedRows([a, b])[0]?.key, keyedRows([a, b])[1]?.key);
});

test("history body text keeps literal [image] input and recognizes pure-image rows by imageCount", () => {
  assert.equal(historyBodyText({ ...row(1, undefined, "user"), preview: "[image]" }), "[image]");
  assert.equal(historyBodyText({ ...row(2, undefined, "user"), preview: "", imageCount: 3 }), "");
  const pureImage = { ...row(3, undefined, "user"), preview: "", imageCount: 3 };
  assert.equal(pureImage.imageCount, 3);
});

test("date filter labels format days, months and years in local time", () => {
  const day = formatTreeDate("2026-07-01", "en");
  assert.match(day, /Jul/);
  assert.match(day, /1/);
  assert.match(formatTreeDate("2026-07", "en"), /Jul/);
  assert.doesNotMatch(formatTreeDate("2026-07", "en"), /Jun|Aug/);
  assert.match(formatTreeDate("2026", "zh-CN"), /2026/);
});

test("mark editing only changes user annotations and accepts other messages, not activity", () => {
  const target = row(21);
  target.marks.push({ author: "router", text: "Separate", references: [1] });
  assert.equal(editMark(target).text, "");
  target.marks.push({ author: "user", text: "Mine", references: [2] });
  const draft = editMark(target);
  assert.equal(draft.text, "Mine");
  assert.equal(canLink(draft, row(3)), true);
  assert.deepEqual(toggleReference(draft, row(2)).references, []);
  assert.deepEqual(toggleReference(draft, row(3)).references, [2, 3]);
  assert.equal(toggleReference(draft, target), draft);
  assert.equal(toggleReference(draft, row(7, undefined, "tool")), draft);
  const full = {
    ...draft,
    references: Array.from({ length: MARK_REFERENCE_LIMIT }, (_, i) => i + 1),
  };
  assert.equal(toggleReference(full, row(50)), full);
  assert.equal(toggleReference(full, row(1)).references.length, MARK_REFERENCE_LIMIT - 1);
  assert.deepEqual(target.marks[1]?.references, [2]);
});

test("history scope follows the query unless explicitly restricted; sources and marks compose", () => {
  const filters = { source: "user", marked: true, date: "2026-12-27", query: "  截图  " } as const;
  const expected = { ...filters, mode: "all", query: "截图", limit: HISTORY_PAGE_LIMIT };
  assert.deepEqual(searchQuery(filters), expected);
  assert.deepEqual(searchQuery({ ...filters, mode: "dialogue" }), {
    ...expected,
    mode: "dialogue",
  });
  assert.deepEqual(searchQuery({ ...filters, date: undefined, query: " " }), {
    mode: "dialogue",
    source: "user",
    marked: true,
    limit: HISTORY_PAGE_LIMIT,
  });
  for (const source of ["worker", "tool", "compaction"] as const) {
    assert.equal(searchQuery({ source, mode: "dialogue" }).mode, "all");
  }
});

test("returning from a direct record restores the exact search and page, even on empty search", () => {
  const filters = { source: "user", marked: true, date: "2026-12-27", query: "截图" } as const;
  const base = { filters, results: { ...searchQuery(filters), before: 90 } };
  const direct = historyRequest(base, { mode: "all", around: 21, toolCallId: "abc" });
  assert.deepEqual(direct.record?.query, { mode: "all", around: 21, limit: HISTORY_PAGE_LIMIT });
  assert.equal(direct.record?.fromResults, false);
  assert.deepEqual(historyRequest(direct, {}), base);
  assert.deepEqual(historyRequest(direct, { search: " " }), base);
  const context = openContext(base, { around: 12, summaryEntryId: 12 });
  assert.equal(context.record?.fromResults, true);
  assert.deepEqual(context.record?.query, { mode: "all", around: 12, limit: HISTORY_PAGE_LIMIT });
  assert.deepEqual(historyRequest(context, {}), base);
  assert.deepEqual(historyRequest(context, { search: " report " }).results, {
    mode: "all",
    query: "report",
    limit: HISTORY_PAGE_LIMIT,
  });
});

test("the transcript can supplement only a settled, unrestricted empty first history page", () => {
  const state = historyRequest({ filters: {}, results: {} }, { search: "ink" });
  const empty: TreePage = { rows: [], older: false, newer: false, conversationId: 1 };
  assert.equal(supplementQuery(state, empty, " ink "), "ink");
  assert.equal(supplementQuery(state, undefined, "ink"), undefined);
  assert.equal(supplementQuery(state, empty, "draft"), undefined);
  assert.equal(supplementQuery(state, { ...empty, rows: [row(1)] }, "ink"), undefined);
  assert.equal(supplementQuery({ ...state, filters: { mode: "all" } }, empty, "ink"), "ink");
  for (const filters of [
    { source: "user" },
    { mode: "dialogue" },
    { marked: true },
    { date: "2026-07" },
  ] as const) {
    assert.equal(supplementQuery({ ...state, filters }, empty, "ink"), undefined);
  }
  assert.equal(
    supplementQuery({ ...state, results: { ...state.results, before: 32 } }, empty, "ink"),
    undefined,
  );
  assert.equal(supplementQuery(openContext(state, { around: 8 }), empty, "ink"), undefined);
});

test("filtered dialogue never fabricates turns from separate matching messages", () => {
  const rows = [row(100, undefined, "assistant"), row(2)];
  for (const query of [
    { mode: "dialogue", marked: true },
    { mode: "dialogue", source: "user" },
  ] as const) {
    assert.ok(historyDayViews(rows, query)[0]?.items.every((item) => item.kind === "result"));
  }
});

test("an opened record reads forward across days and keeps API cursors and batched notices intact", () => {
  const reply = { ...row(11, undefined, "reply"), workerId: WorkerId.from(2) };
  const second = { ...reply, workerId: WorkerId.from(3) };
  const ask = row(8, undefined, "user");
  const call = row(9, undefined, "tool");
  const answer = row(15, "2026-07-02", "assistant");
  const rows = [answer, reply, second, call, ask];
  const query = { mode: "all", around: 9 } as const;
  const record = historyDayViews(rows, query, true);
  assert.deepEqual(
    record.map((day) => day.date),
    ["2026-07-01", "2026-07-02"],
  );
  const ordered = record.flatMap((day) => day.ordered);
  assert.deepEqual(ordered, [ask, call, reply, second, answer]);
  assert.equal(moveTreeSelection(ordered, call, -1), ask);
  assert.equal(moveTreeSelection(ordered, call, 1), reply);
  assert.deepEqual(
    historyDayViews(rows, { mode: "all", query: "request" }).flatMap((day) => day.ordered),
    [answer, reply, second, call, ask],
  );
  const page = { rows, conversationId: 1, older: true, newer: true };
  assert.equal(pageQuery(query, page, "older").before, 8);
  assert.equal(pageQuery(query, page, "newer").after, 15);
});

test("a direct call or summary must match the exact entry and detail, not a neighbouring message", () => {
  const call = { ...row(8, undefined, "tool"), toolCallId: "demo" };
  const summary = row(9, undefined, "compaction");
  const rows = [summary, call, row(1)];
  assert.equal(historyTarget(rows, { around: 8, toolCallId: "demo" }), call);
  assert.equal(historyTarget(rows, { around: 1, toolCallId: "demo" }), undefined);
  assert.equal(historyTarget(rows, { around: 9, summaryEntryId: 9 }), summary);
  assert.equal(historyTarget(rows, { around: 1, summaryEntryId: 1 }), undefined);
  assert.deepEqual(
    toolsForRow(call).map((tool) => tool.id),
    ["demo"],
  );
});

test("a pure-quote user message without preview text can be linked as a mark reference", () => {
  const draft = editMark(row(5, undefined, "user"));
  const pureQuote = { ...row(9, undefined, "user"), preview: "", quote: "只引用了这段话" };
  assert.equal(historyBodyText(pureQuote), "");
  assert.equal(canLink(draft, pureQuote), true);
});

test("a tool from a failed generation has a detail target but no transcript step", () => {
  const tool = { id: "call-error", name: "grep", preview: "needle", recordOnly: true };
  const record = { ...row(8, undefined, "tool"), toolCallId: tool.id, tools: [tool] };
  const items = reduceTranscript([
    {
      id: 8,
      kind: "pi.assistant",
      conversationId: 1,
      model: [
        {
          role: "assistant",
          stopReason: "error",
          errorMessage: "provider failed",
          content: [{ type: "toolCall", id: tool.id, name: "grep", arguments: {} }],
        },
      ],
    },
  ]);
  assert.deepEqual(
    items.map((item) => item.kind),
    ["error"],
  );
  assert.equal(historyTarget([record], { around: 8, toolCallId: tool.id }), record);
  assert.equal(treeFocus(record, 1), undefined);
  const mixed = { ...row(9, undefined, "assistant"), tools: [tool] };
  assert.deepEqual(treeFocus(mixed, 1), { kind: "message", key: "9:0", conversationId: 1 });
  assert.equal(treeFocus(mixed, 1, tool), undefined);
  const executed = { id: "executed", name: "read", preview: "missing.txt" };
  assert.deepEqual(treeFocus({ ...mixed, tools: [executed] }, 1, executed), {
    kind: "message",
    key: "tool:9:0:executed",
    conversationId: 1,
  });
});

test("a tree jump reveals exactly the selected background notice or tool without unsilencing other activity", () => {
  const items = reduceTranscript([
    {
      id: 5,
      kind: "eevee.task-notification",
      conversationId: 1,
      model: [{ role: "user", content: "Done" }],
      data: { taskId: "task-1", command: "npm test", status: "completed", exitCode: 0 },
    },
    {
      id: 6,
      kind: "pi.assistant",
      conversationId: 1,
      model: [
        {
          role: "assistant",
          content: [
            { type: "toolCall", id: "call-1", name: "end_turn", arguments: {} },
            { type: "toolCall", id: "call-2", name: "read", arguments: {} },
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(silenceBackgroundCoordination(items), []);
  const task = treeFocus(row(5, undefined, "task"), 1);
  const tool = treeFocus({ ...row(6, undefined, "tool"), toolCallId: "call-1" }, 1);
  assert.ok(task?.kind === "message" && tool?.kind === "message");
  const notice = silenceBackgroundCoordination(items, undefined, task.key);
  assert.equal(focusRowKey(notice, task.key), task.key);
  assert.equal(notice.length, 1);
  const revealed = silenceBackgroundCoordination(items, undefined, tool.key);
  assert.ok(focusRowKey(revealed, tool.key));
  assert.equal(revealed.length, 1);
  assert.ok(revealed[0]?.kind === "worked" && revealed[0].steps.length === 1);
  const answer = treeFocus({ ...row(9), questionId: QuestionId.from(3) }, 1);
  assert.ok(answer?.kind === "message");
  assert.equal(answer.key, "question:q-3");
});

test("previews drop Markdown syntax from messages but keep commands verbatim", () => {
  assert.equal(
    treePreview({ source: "assistant", preview: "**RSS** is done, see [feed](eevee:t-1)." }),
    "RSS is done, see feed.",
  );
  assert.equal(
    treePreview({
      source: "assistant",
      preview:
        "Two paths.\n\n| Format | State |\n| --- | :-: |\n| CSV | slow |\n\n---\n\n### Next\n\n- Fix CSV\n- [ ] Add tests\n\nSee [csv.ts](eevee:file/src/c…",
    }),
    "Two paths. Format State CSV slow Next: Fix CSV · Add tests See csv.ts…",
  );
  assert.equal(treePreview({ source: "tool", preview: "ls *.ts | wc -l" }), "ls *.ts | wc -l");
});
