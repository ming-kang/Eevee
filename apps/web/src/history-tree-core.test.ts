import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MARK_REFERENCE_LIMIT,
  QuestionId,
  type TreePage,
  type TreeQuery,
  type TreeRow,
  WorkerId,
} from "@eevee/protocol";
import {
  canLink,
  editMark,
  filterTreeQuery,
  findToolRow,
  formatTreeDate,
  groupTurns,
  HISTORY_PAGE_LIMIT,
  historyBodyText,
  historyContext,
  historyDayViews,
  keyedRows,
  latestQuery,
  moveTreeSelection,
  pageQuery,
  requestToQuery,
  toggleReference,
  treeDays,
  treeFocus,
  treePreview,
  treeSelection,
  turnRows,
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

test("a history row leads with the user's words and reveals only relevant context", () => {
  const message = row(14);
  message.quote = "You were reading the guide";
  message.marks.push({ author: "router", text: "Important decision", references: [] });
  assert.deepEqual(historyContext(message, "user", ""), { quote: false, marks: false });
  assert.deepEqual(historyContext(message, "marked", ""), { quote: false, marks: true });
  assert.deepEqual(historyContext(message, "dialogue", "GUIDE"), { quote: true, marks: false });
  assert.deepEqual(historyContext(message, "all", "guide decision"), { quote: true, marks: true });
  assert.equal(historyContext({ ...message, preview: "" }, "user", "").quote, true);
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
    [22, 24, 17, 18],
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
    mode: "user",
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
  const filters = { mode: "marked", date: "2026-12", limit: HISTORY_PAGE_LIMIT } as const;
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
    mode: "dialogue",
    limit: HISTORY_PAGE_LIMIT,
    query: "needle",
  });
  assert.deepEqual(requestToQuery({ mode: "marked" }), {
    mode: "marked",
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
  assert.equal(day?.turns, undefined);
  assert.deepEqual(day?.ordered, rows);
  const [unfiltered] = historyDayViews(rows, { mode: "dialogue" });
  assert.deepEqual(unfiltered?.ordered, rows.toReversed());
});

test("browse turns lead with chronological user words and keep replies in order", () => {
  const u1 = row(10, "2026-07-01", "user");
  const u1b = row(11, "2026-07-01", "user");
  const a1a = row(13, "2026-07-01", "assistant");
  const a1b = row(14, "2026-07-01", "assistant");
  const u2 = row(20, "2026-07-01", "user");
  const rowsDesc = [u2, a1b, a1a, u1b, u1];
  const turns = groupTurns(rowsDesc);
  assert.equal(turns.length, 2);
  assert.deepEqual(
    turns[0]?.users.map((r) => r.entryId),
    [20],
  );
  assert.deepEqual(turns[0]?.replies, []);
  assert.deepEqual(
    turns[1]?.users.map((r) => r.entryId),
    [10, 11],
  );
  assert.deepEqual(
    turns[1]?.replies.map((r) => r.entryId),
    [13, 14],
  );
  assert.deepEqual(
    turnRows(turns).map((r) => r.entryId),
    [20, 10, 11, 13, 14],
  );
});

test("orphan replies cut by a page window never pair with an adjacent question", () => {
  const orphanA = row(101, undefined, "assistant");
  const orphanB = row(103, undefined, "assistant");
  const nextUser = row(105, undefined, "user");
  const nextReply = row(107, undefined, "assistant");
  const turns = groupTurns([nextReply, nextUser, orphanB, orphanA]);
  assert.equal(turns.length, 2);
  assert.deepEqual(
    turns[0]?.users.map((r) => r.entryId),
    [105],
  );
  assert.deepEqual(
    turns[0]?.replies.map((r) => r.entryId),
    [107],
  );
  assert.deepEqual(turns[1]?.users, []);
  assert.deepEqual(
    turns[1]?.replies.map((r) => r.entryId),
    [101, 103],
  );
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

test("filter query clearing date drops the date key while mode switches keep it", () => {
  const base: TreeQuery = {
    mode: "marked",
    date: "2026-12-27",
    query: "截图",
    around: 42,
    limit: HISTORY_PAGE_LIMIT,
  };
  assert.deepEqual(filterTreeQuery(base, "marked", undefined, "截图", 42), {
    mode: "marked",
    query: "截图",
    around: 42,
    limit: HISTORY_PAGE_LIMIT,
  });
  assert.deepEqual(filterTreeQuery(base, "user", base.date, "截图", 42), {
    mode: "user",
    date: "2026-12-27",
    query: "截图",
    around: 42,
    limit: HISTORY_PAGE_LIMIT,
  });
});

test("a pure-quote user message without preview text can be linked as a mark reference", () => {
  const draft = editMark(row(5, undefined, "user"));
  const pureQuote = { ...row(9, undefined, "user"), preview: "", quote: "只引用了这段话" };
  assert.equal(historyBodyText(pureQuote), "");
  assert.equal(canLink(draft, pureQuote), true);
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
  const notice = silenceBackgroundCoordination(items, undefined, task.key);
  assert.equal(focusRowKey(notice, task.key), task.key);
  assert.equal(notice.length, 1);
  const revealed = silenceBackgroundCoordination(items, undefined, tool.key);
  assert.ok(focusRowKey(revealed, tool.key));
  assert.equal(revealed.length, 1);
  assert.ok(revealed[0]?.kind === "worked" && revealed[0].steps.length === 1);
  assert.equal(treeFocus({ ...row(9), questionId: QuestionId.from(3) }, 1).key, "question:q-3");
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
