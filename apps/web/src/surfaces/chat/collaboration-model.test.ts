import assert from "node:assert/strict";
import test from "node:test";
import { asConversationView, TicketId, type TranscriptItem, WorkerId } from "@eevee/protocol";
import {
  collaboration,
  exchangePreview,
  forSession,
  hasCollaboration,
  returnPoint,
} from "./collaboration-model.ts";
import {
  type DispatchStep,
  type NoticeRow,
  projectHistory,
  type Step,
  type ToolStep,
} from "./timeline.ts";

test("a history entry remembers nearby open folds for its own conversation only", () => {
  const session = { projectId: "a", conversationId: 1 };
  const keys = ["first", "second", "last"];
  const point = returnPoint(session, "last/w-7", keys);
  keys.splice(1, 1);
  assert.deepEqual(forSession(session, point)?.expanded, ["first", "second", "last"]);
  assert.deepEqual(returnPoint(session, "last/w-7", keys).expanded, ["first", "last"]);
  assert.equal(forSession({ ...session, conversationId: 2 }, point), undefined);
  assert.equal(forSession({ ...session, projectId: "b" }, point), undefined);
  const many = Array.from({ length: 500 }, (_, index) => `key-${index}`);
  const large = returnPoint(session, "key-484/w-7", many);
  assert.equal(large.expanded.length, 64);
  assert.ok(large.expanded.includes("key-484") && large.expanded.includes("key-483"));
});

const ids = { ticketId: TicketId.from(2), workerId: WorkerId.from(4) };
const dispatch: DispatchStep = {
  ...ids,
  kind: "dispatch",
  key: "d",
  entryId: 30,
  text: "复核 **新版**",
};
const report: NoticeRow = {
  ...ids,
  kind: "notice",
  key: "r",
  entryId: 42,
  source: "worker",
  text: "报告",
};
const oldReply: NoticeRow = {
  ...report,
  status: "replied",
  answerEntryId: 21,
  text: "旧回复",
  title: "导航",
};
const tool: ToolStep = {
  kind: "tool",
  key: "s",
  name: "worker",
  status: "done",
  callId: "send",
  entryId: 27,
  args: { action: "send", workerId: ids.workerId, message: dispatch.text },
  details: ids,
};

test("a late batch cannot supersede the instruction; a newer answer links to the Worker, not the batch", () => {
  const steps = [dispatch, oldReply, oldReply];
  const messages = collaboration(steps);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.title, "导航");
  assert.equal(messages[0]?.text, "复核 新版");
  assert.equal(messages[0]?.answerEntryId, undefined);
  const next = collaboration([
    ...steps,
    { ...oldReply, answerEntryId: 37, text: "新回复" },
    oldReply,
  ]);
  assert.deepEqual(
    next.map((item) => [item.from, item.text, item.answerEntryId]),
    [["worker", "新回复", 37]],
  );
});

test("reports do not gain an anchor or replace a possibly newer assignment", () => {
  const merged = collaboration([dispatch, report, report]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.from, "router");
  assert.equal(merged[0]?.answerEntryId, undefined);
  assert.equal(merged[0]?.report, report.text);
  const reply = collaboration([oldReply, report]);
  assert.equal(reply.length, 1);
  assert.equal(reply[0]?.answerEntryId, 21);
  assert.equal(reply[0]?.report, report.text);
  assert.equal(collaboration([{ ...report, entryId: 11 }, dispatch]).length, 1);
  assert.equal(collaboration([oldReply, { ...report, text: oldReply.text }]).length, 1);
  for (const status of ["failed", "stopped"] as const) {
    const failure = collaboration([{ ...oldReply, status, text: "" }]);
    assert.equal(failure[0]?.issue, status);
    const unresolved = collaboration([dispatch, { ...report, status }, report]);
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0]?.issue, status);
    const retry = [{ ...report, status, entryId: 10 }, dispatch];
    assert.equal(collaboration(retry)[0]?.issue, status);
    assert.equal(collaboration([...retry, oldReply])[0]?.issue, undefined);
    assert.equal(failure[0]?.answerEntryId, undefined);
  }
});

test("only confirmed, attributable exchanges count, not receipts, pending calls or internal activity", () => {
  const steps: Step[] = [
    { ...tool, status: "failed" },
    { ...tool, status: "running" },
    { ...tool, args: { action: "close" } },
    { ...tool, name: "message_router" },
    { ...tool, details: undefined, output: "Sent to Worker w-4 on t-2." },
    { ...tool, args: undefined },
    { ...tool, args: { action: "start", title: "没有找到正文" } },
    { ...report, workerId: undefined },
    { ...report, source: "ticket" },
  ];
  assert.equal(hasCollaboration(steps), false);
  assert.deepEqual(collaboration(steps), []);
  assert.equal(hasCollaboration([tool]), true);
  assert.equal(
    collaboration([{ ...tool, details: undefined, dispatchNote: dispatch }])[0]?.ticketId,
    ids.ticketId,
  );
  assert.equal(
    collaboration([{ ...tool, dispatchNote: { ...dispatch, workerId: WorkerId.from(7) } }]).length,
    0,
  );
});

test("multiple Workers retain distinct bounded previews, including code-only messages", () => {
  const code = "```ts\nconst value = 1;\n```";
  const long = "完整段落".repeat(2000);
  const messages = collaboration([
    dispatch,
    { ...dispatch, workerId: WorkerId.from(9), text: long },
    { ...report, answerEntryId: 39, status: "replied", text: code },
  ]);
  assert.deepEqual(
    messages.map((item) => item.workerId),
    [ids.workerId, WorkerId.from(9)],
  );
  assert.match(messages[0]?.text ?? "", /const value = 1;/);
  assert.equal(messages[1]?.text.length, 64);
});

test("projected tool + dispatch is one exchange; gaps keep unrelated windows separate", () => {
  const entries = asConversationView({
    conversation: { id: 1 },
    docs: {},
    entries: [
      {
        id: 2,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            timestamp: 900,
            content: [
              {
                type: "toolCall",
                id: "start",
                name: "worker",
                arguments: {
                  action: "start",
                  ticketId: ids.ticketId,
                  title: "导航",
                  prompt: "检查",
                },
              },
            ],
          },
        ],
      },
      {
        id: 3,
        conversationId: 1,
        kind: "eevee.router-dispatch",
        data: { ...ids, text: "检查", at: 1000 },
      },
      {
        id: 5,
        conversationId: 1,
        kind: "pi.toolResult",
        model: [
          {
            role: "toolResult",
            timestamp: 1100,
            toolCallId: "start",
            toolName: "worker",
            content: [],
            isError: false,
            details: ids,
          },
        ],
      },
      {
        id: 11,
        conversationId: 1,
        kind: "eevee.notice",
        data: {
          type: "worker_replies",
          replies: [
            {
              ...ids,
              title: "工单",
              workerTitle: "导航",
              status: "replied",
              body: "完成",
              answerEntryId: 8,
              editedPaths: [],
            },
          ],
        },
      },
    ],
  }).entries;
  const items: TranscriptItem[] = entries.map((entry) => ({ kind: "entry", entry }));
  const after = entries[2]?.id;
  const upTo = entries[3]?.id;
  assert.ok(after && upTo);
  items.splice(3, 0, { kind: "gap", after, upTo });
  const groups = projectHistory(items).rows.flatMap((row) =>
    row.kind === "process" && hasCollaboration(row.steps) ? [collaboration(row.steps)] : [],
  );
  assert.deepEqual(
    groups.map((group) => group.map((item) => [item.title, item.text, item.answerEntryId])),
    [[["导航", "检查", undefined]], [["导航", "完成", 8]]],
  );
});

test("exchangePreview labels direction once per exchange without dropping report or localization", () => {
  const [item] = collaboration([
    { ...dispatch, text: "核对标题用词" },
    { ...report, text: "已对照术语" },
  ]);
  assert.ok(item);
  assert.equal(exchangePreview(item, "zh-CN"), "发出：核对标题用词 · 收到：已对照术语");
  assert.equal(exchangePreview({ ...item, report: undefined }, "zh-CN"), "发出：核对标题用词");
  assert.equal(
    exchangePreview({ ...item, from: "worker", report: undefined }, "en"),
    "核对标题用词",
  );
  assert.equal(
    exchangePreview({ ...item, report: "Checked" }, "en"),
    "Sent: 核对标题用词 · Received: Checked",
  );
});
