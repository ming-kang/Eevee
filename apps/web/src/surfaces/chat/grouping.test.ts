import assert from "node:assert/strict";
import test from "node:test";
import {
  asConversationView,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type LiveState,
  liveStateOf,
  type ProjectId,
  QuestionId,
  type RouterQuestion,
  TicketId,
  type TranscriptItem,
  WorkerId,
} from "@eevee/protocol";
import { askQuestionId, decisionView, isDecisionGroupStep } from "./decision-model.ts";
import { groupConversationRows, reconcileProcessRows } from "./grouping.ts";
import { targetRow } from "./locations.ts";
import {
  type ChatRow,
  needsDialogue,
  projectHistory,
  type Step,
  shouldCompactSender,
  timeline,
} from "./timeline.ts";
import {
  hasVisibleWorkSteps,
  toolInspectorRequest,
  toolItemState,
  visibleWorkSteps,
  workSummary,
} from "./work-model.ts";

function pick<T>(value: T | undefined): T {
  assert.ok(value !== undefined, "expected defined value");
  return value;
}

const text = (value: string) => ({ type: "text", text: value });
const thinking = (value: string) => ({ type: "thinking", thinking: value });
const call = (id: string, name = "read", args: Record<string, unknown> = { path: "a.ts" }) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
function entry(
  id: number,
  kind: string,
  message?: EntryModelMessagePayload,
  data?: unknown,
): TranscriptItem {
  const payload: EntryRecordPayload = {
    id,
    conversationId: 1,
    kind,
    byTaskId: id + 100,
    ...(message && { model: [{ timestamp: id * 1000, ...message }] }),
    data,
  };
  const item = asConversationView({ conversation: { id: 1 }, entries: [payload], docs: {} })
    .entries[0];
  assert.ok(item);
  return { kind: "entry", entry: item };
}
const assistant = (id: number, ...blocks: unknown[]) =>
  entry(id, "pi.assistant", { role: "assistant", content: blocks });
const user = (id: number, body: string) => entry(id, "pi.user", { role: "user", content: body });
const result = (
  id: number,
  toolCallId: string,
  toolName = "read",
  isError = false,
  details?: unknown,
  outputText?: string,
) =>
  entry(id, "pi.toolResult", {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [text(outputText ?? (isError ? "boom: command failed" : "ok output"))],
    durationMs: 20,
    isError,
    details: details ?? (isError ? { exitCode: 1 } : undefined),
  });
const notice = (id: number, data: unknown) =>
  entry(id, "eevee.notice", { role: "user", content: "envelope" }, data);

function chat(items: readonly TranscriptItem[], live?: LiveState): ChatRow[] {
  return timeline(projectHistory(items), live).filter((row) => row.kind !== "date");
}

const questionItem: RouterQuestion = {
  id: QuestionId.from(9),
  items: [
    {
      question: "Which branch?",
      options: [{ label: "main" }, { label: "dev" }],
      recommended: "main",
    },
  ],
  status: "pending",
  createdAt: 4000,
  updatedAt: 4000,
};
const workerRef = {
  kind: "worker",
  ticketId: TicketId.from(4),
  workerId: WorkerId.from(3),
} as const;
const projectId = "p-11111111-1111-1111-1111-111111111111" as ProjectId;

test("long work segment unifies tools, non-zero exits, tool failures, tasks and collaboration without fragment rows", () => {
  const rows = chat([
    user(1, "run a long pass"),
    assistant(2, call("r1", "read")),
    result(3, "r1"),
    assistant(4, call("b1", "bash", { command: "rg missing" })),
    result(5, "b1", "bash", true, { exitCode: 1 }),
    entry(6, "eevee.task-notification", undefined, {
      taskId: "task-6",
      command: "node bg-6.mjs",
      status: "completed",
    }),
    assistant(7, call("w1", "worker", { action: "send", workerId: "w-2", message: "check" })),
    result(8, "w1", "worker"),
    entry(9, "eevee.task-notification", undefined, {
      taskId: "task-9",
      command: "node bg-9.mjs",
      status: "completed",
    }),
    assistant(10, call("t1", "ticket", { action: "edit", ticketId: "t-1" })),
    result(11, "t1", "ticket"),
    assistant(12, call("et", "end_turn", {})),
    result(13, "et", "end_turn"),
    entry(14, "eevee.task-notification", undefined, {
      taskId: "task-14",
      command: "node bg-14.mjs",
      status: "failed",
      exitCode: 3,
    }),
    assistant(15, call("r2", "read")),
    result(16, "r2"),
  ]);
  assert.deepEqual(
    rows.map((r) => (r.kind === "process" ? `process:${r.category}` : r.kind)),
    ["user", "process:work"],
  );
  const group = pick(rows[1]);
  assert.ok(group.kind === "process");
  assert.equal(
    rows.some((r) => r.kind !== "user" && r.kind !== "process"),
    false,
    "no task/completed/end_turn fragment rows exist in ChatRow model",
  );
  const visible = visibleWorkSteps(group.steps);
  assert.deepEqual(
    visible.filter((s) => s.kind === "tool").map((s) => (s.kind === "tool" ? s.name : "")),
    ["read", "bash", "worker", "ticket", "read"],
  );
  assert.equal(visible.filter((s) => s.kind === "task").length, 3);
  assert.ok(targetRow(rows, 6) === group);
  assert.ok(targetRow(rows, 13) === group);
});

test("work runs never cross real assistant text, public reports, router delegation bubbles, decisions, blocking failures, compaction or gaps", () => {
  const REPORT = "PUBLIC_REPORT_BODY_只出现一次";
  const rows = chat([
    assistant(1, call("a", "read")),
    result(2, "a"),
    assistant(3, text("interim narration")),
    assistant(4, call("b", "read")),
    result(5, "b"),
    assistant(6, call("mr", "message_router", { message: REPORT })),
    result(7, "mr", "message_router"),
    assistant(8, call("c", "read")),
    result(9, "c"),
    entry(
      10,
      "eevee.router-message",
      { role: "user", content: "delegation body" },
      { text: "delegation body", assignment: { ticketId: "t-1", title: "delegation" } },
    ),
    assistant(11, call("d", "read")),
    result(12, "d"),
    notice(13, { type: "question_answered", questionId: "q-50", questions: ["q"], answers: ["a"] }),
    { kind: "gap", after: 13, upTo: 20 } as unknown as TranscriptItem,
    assistant(21, call("e", "read")),
    result(22, "e"),
  ]);
  const processes = rows.filter(
    (r): r is Extract<ChatRow, { kind: "process" }> => r.kind === "process",
  );
  for (const row of processes) {
    assert.equal(row.category, "work");
    assert.equal(
      row.steps.some((s) => s.kind === "notice" && s.source === "router"),
      false,
    );
    assert.equal(
      row.steps.some((s) => s.kind === "tool" && s.name === "ask_user"),
      false,
    );
  }
  assert.ok(processes.length >= 4);
  assert.equal(
    rows.filter((r) => r.kind === "assistant" && r.report && r.text === REPORT).length,
    1,
  );
  const blocking = chat([
    assistant(1, call("x", "bash", { command: "exit 2" })),
    result(2, "x", "bash", true, { exitCode: 2 }),
    entry(3, "pi.assistant", {
      role: "assistant",
      stopReason: "error",
      errorMessage: "model crashed",
      content: [],
    }),
  ]);
  assert.ok(blocking.some((r) => r.kind === "failure"));
});

test("thinking never leaks raw CoT, settled thinking leaves no receipt or split, single live thinking stays visible", () => {
  const SENTINEL = "SENTINEL_RAW_COT_88ab_DO_NOT_RENDER";
  const rows = chat([
    assistant(1, thinking(`${SENTINEL} first`), call("a", "read")),
    result(2, "a"),
    assistant(3, thinking(`${SENTINEL} done`), call("b", "bash", { command: "ls" })),
    result(4, "b", "bash"),
    assistant(5, text("结论正文")),
  ]);
  const workRows = rows.filter((r) => r.kind === "process");
  assert.equal(workRows.length, 1);
  const group = pick(workRows[0]);
  assert.ok(group.kind === "process");
  assert.equal(
    visibleWorkSteps(group.steps).some((s) => s.kind === "thinking"),
    false,
  );
  assert.equal(JSON.stringify(visibleWorkSteps(group.steps)).includes(SENTINEL), false);

  const liveOnly = chat(
    [],
    liveStateOf({
      docs: {
        "pi.live": {
          run: { taskId: 101 },
          generation: {
            attempt: 1,
            message: {
              role: "assistant",
              timestamp: 5000,
              content: [thinking(`${SENTINEL} live`)],
            },
          },
        },
      } as never,
    }),
  );
  const liveGroup = liveOnly.find((r) => r.kind === "process");
  assert.ok(liveGroup?.kind === "process");
  const liveVisible = visibleWorkSteps(liveGroup.steps);
  assert.equal(liveVisible.length, 1);
  assert.equal(liveVisible[0]?.kind, "thinking");
  assert.ok(
    hasVisibleWorkSteps(liveGroup.steps),
    "live thinking counts as visible so it never renders an empty hidden group",
  );
  assert.equal(
    workSummary(liveGroup.steps, "zh-CN").summary.includes(SENTINEL),
    false,
    "live summary never includes raw CoT",
  );
});

test("decision evidence: failed or unproven ask_user/withdraw_question fall back to ordinary work tool lines, never fake answered/withdrawn cards", () => {
  const failedAsk = chat([
    assistant(1, call("ask-f", "ask_user", { questions: questionItem.items })),
    result(2, "ask-f", "ask_user", true, {}, "Only the Router can ask questions."),
  ]);
  assert.equal(
    failedAsk.some((r) => r.kind === "process" && r.category === "decision"),
    false,
  );
  const failedWork = failedAsk.find((r) => r.kind === "process");
  assert.ok(failedWork?.kind === "process" && failedWork.category === "work");
  const ftool = pick(
    failedWork.steps.find((s): s is Extract<Step, { kind: "tool" }> => s.kind === "tool"),
  );
  assert.equal(isDecisionGroupStep(ftool), false);
  assert.equal(toolItemState(ftool), "failed");
  assert.equal(
    decisionView(ftool, undefined, ["fake answer"]).status,
    "unknown",
    "failed tool never claims answered from notice",
  );

  const failedWithdraw = chat([
    assistant(5, call("wd-f", "withdraw_question", { questionId: "q-9" })),
    result(
      6,
      "wd-f",
      "withdraw_question",
      true,
      { exitCode: 1 },
      "Cannot withdraw an already answered question.",
    ),
  ]);
  assert.equal(
    failedWithdraw.some((r) => r.kind === "process" && r.category === "decision"),
    false,
  );
  const wfTool = pick(
    failedWithdraw
      .flatMap((r) => (r.kind === "process" ? r.steps : []))
      .find((s): s is Extract<Step, { kind: "tool" }> => s.kind === "tool"),
  );
  assert.notEqual(decisionView(wfTool).status, "withdrawn");

  const unprovenWithdraw = chat([
    assistant(8, call("wd-u", "withdraw_question", { questionId: "q-9" })),
    result(
      9,
      "wd-u",
      "withdraw_question",
      false,
      { questionId: "q-9", status: "pending" },
      "Question q-9 · pending.",
    ),
  ]);
  assert.equal(
    unprovenWithdraw.some((r) => r.kind === "process" && r.category === "decision"),
    false,
  );

  const provenWithdraw = chat([
    assistant(12, call("wd-ok", "withdraw_question", { questionId: "q-77" })),
    result(
      13,
      "wd-ok",
      "withdraw_question",
      false,
      { questionId: "q-77", status: "withdrawn" },
      "Question q-77 · withdrawn.",
    ),
  ]);
  const wdDec = provenWithdraw.find((r) => r.kind === "process" && r.category === "decision");
  assert.ok(
    wdDec?.kind === "process",
    "proven withdrawn question becomes a light decision receipt",
  );
  const wdStep = pick(wdDec.steps[0]);
  assert.ok(wdStep.kind === "tool");
  assert.equal(decisionView(wdStep).status, "withdrawn");

  const ambiguousAsk = chat([
    assistant(20, call("ask-u", "ask_user", { questions: questionItem.items })),
    result(21, "ask-u", "ask_user", false, undefined, "Receipt text without status words"),
  ]);
  const uStep = pick(
    ambiguousAsk
      .flatMap((r) => (r.kind === "process" ? r.steps : []))
      .find((s): s is Extract<Step, { kind: "tool" }> => s.kind === "tool"),
  );
  assert.equal(decisionView(uStep).status, "unknown", "ambiguous output never guesses answered");
});

test("Ask User pending/answered stay outside work stack, adjacent duplicate or withdrawn receipts for same question merge into one card group, hidden end_turn between them does not create empty rows", () => {
  const q = {
    ...questionItem,
    id: QuestionId.from(101),
    items: [
      { question: "采用哪种上线策略？", options: [{ label: "方案乙" }, { label: "方案甲" }] },
    ],
  };
  const qid = "q-101";
  const rows = chat([
    assistant(10, call("ask-d", "ask_user", { questions: q.items })),
    result(
      11,
      "ask-d",
      "ask_user",
      false,
      { questionId: qid, status: "pending" },
      `Question ${qid} · pending.`,
    ),
    assistant(12, call("et", "end_turn", {})),
    result(13, "et", "end_turn", false, undefined, "Turn ended."),
    assistant(14, call("wd", "withdraw_question", { questionId: qid })),
    result(
      15,
      "wd",
      "withdraw_question",
      false,
      { questionId: qid, status: "withdrawn" },
      `Question ${qid} · withdrawn.`,
    ),
    notice(20, {
      type: "question_answered",
      questionId: qid,
      questions: q.items.map((i) => i.question),
      answers: ["不应重复"],
    }),
  ]);
  const decisionRows = rows.filter((r) => r.kind === "process" && r.category === "decision");
  assert.equal(
    decisionRows.length,
    1,
    "same question ask+withdraw across hidden end_turn merges to ONE decision group",
  );
  const dec = pick(decisionRows[0]);
  assert.ok(dec.kind === "process");
  assert.equal(
    dec.steps[0]?.kind === "tool" && dec.steps[0].name,
    "withdraw_question",
    "withdrawn step first renders lightweight withdrawn receipt",
  );
  assert.equal(targetRow(rows, 11), dec, "original ask result still locates merged group");
  assert.equal(targetRow(rows, 15), dec, "withdraw result locates merged group");
  assert.equal(
    targetRow(rows, 13),
    dec,
    "hidden end_turn between them also resolves without extra group row",
  );
  assert.ok(
    rows
      .filter(
        (r): r is Extract<ChatRow, { kind: "process" }> =>
          r.kind === "process" && r.category === "work",
      )
      .every((r) => hasVisibleWorkSteps(r.steps)),
    "no all-hidden placeholder work group rows emitted around decision",
  );
  const answeredNotices = rows.filter((r) => r.kind === "notice" && r.source === "answered");
  assert.equal(answeredNotices.length, 1);
});

test("answered decision focus: question_answered notice dedupe metadata and fallback answers never duplicate question body rows", () => {
  const answer = "方案乙 — 补充说明先灰度";
  const question = "采用哪种上线策略？";
  const q = {
    ...questionItem,
    id: "q-102" as RouterQuestion["id"],
    items: [{ question, options: [{ label: "方案乙" }, { label: "方案甲" }] }],
  };
  const both = chat([
    assistant(30, call("ask-d", "ask_user", { questions: q.items })),
    result(
      31,
      "ask-d",
      "ask_user",
      false,
      { kind: "ask_user", item: q },
      "Question q-102 · pending.",
    ),
    notice(40, {
      type: "question_answered",
      questionId: "q-102",
      questions: [question],
      answers: [answer],
    }),
  ]);
  const decisionRow = both.find((r) => r.kind === "process" && r.category === "decision");
  const answeredNotice = both.find((r) => r.kind === "notice" && r.source === "answered");
  assert.ok(decisionRow?.kind === "process" && answeredNotice?.kind === "notice");
  assert.equal(answeredNotice.hasAskCard, true);
  assert.equal(answeredNotice.askResultId, 31);
  assert.equal(
    answeredNotice.redundantAnswered,
    true,
    "adjacent answered notice collapses to anchor only",
  );
  assert.deepEqual(decisionRow.answers, [answer]);
  const step = pick(decisionRow.steps[0]);
  assert.ok(step.kind === "tool");
  const view = decisionView(step, undefined, decisionRow.answers);
  assert.equal(view.status, "answered");
  assert.deepEqual(view.answers, [answer]);
});

test("groupConversationRows and reconcileProcessRows preserve stable identities without mutating frozen rows", () => {
  const base: ChatRow[] = chat([
    user(1, "start"),
    assistant(2, call("a", "read"), call("b", "read")),
    result(3, "a"),
    result(4, "b"),
  ]);
  for (const row of base) {
    if (row.kind === "process") {
      Object.freeze(row.steps);
      row.steps.forEach((s) => {
        Object.freeze(s);
      });
    }
    Object.freeze(row);
  }
  Object.freeze(base);
  const once = timeline(
    projectHistory([
      user(1, "start"),
      assistant(2, call("a", "read"), call("b", "read")),
      result(3, "a"),
      result(4, "b"),
    ]),
  ).filter((r) => r.kind !== "date");
  const groupedOnce = groupConversationRows(once);
  const regrouped = groupConversationRows(groupedOnce);
  const reconciled = reconcileProcessRows(regrouped, groupedOnce);
  assert.equal(reconciled[reconciled.length - 1], groupedOnce[groupedOnce.length - 1]);
});

test("live updates merge into existing work run and keep previous untouched rows referentially equal", () => {
  const base: TranscriptItem[] = [
    { kind: "earlier" },
    user(1, "go"),
    assistant(2, call("a", "bash", { command: "ls" })),
    result(3, "a", "bash"),
    assistant(4, call("b", "bash", { command: "npm test" })),
  ];
  const history = projectHistory(base);
  const live = liveStateOf({
    docs: {
      "pi.live": { tools: [{ name: "bash", callId: "b", status: "running", output: "chunk" }] },
    },
  } as never);
  const running = timeline(history, live);
  const rGroup = targetRow(running, 4);
  assert.ok(rGroup?.kind === "process" && rGroup.category === "work");
  const settled = [...base, result(5, "b", "bash", true, { exitCode: 1 })];
  const settledRows = timeline(projectHistory(settled), live);
  assert.equal(targetRow(settledRows, 3), targetRow(settledRows, 5));
  assert.equal(
    needsDialogue(
      projectHistory([{ kind: "earlier" }, assistant(1, call("x")), result(2, "x")]).rows,
    ),
    true,
  );

  const liveReused = timeline(history, live);
  const again = timeline(history, live);
  assert.deepEqual(
    reconcileProcessRows(again, liveReused).map((r) => r.key),
    liveReused.map((r) => r.key),
  );
});

test("decision helper and shouldCompactSender invariants remain intact", () => {
  const row = targetRow(
    chat([
      assistant(1, call("ask-z", "ask_user", { questions: questionItem.items })),
      result(
        2,
        "ask-z",
        "ask_user",
        false,
        { kind: "ask_user", item: questionItem },
        "Question q-9 · pending.",
      ),
    ]),
    2,
  );
  if (row?.kind !== "process") assert.fail("expected process row");
  const tool = pick(row.steps[0]);
  assert.ok(tool.kind === "tool" && askQuestionId(tool) === "q-9");
  const finalReply = chat([assistant(20, text("final answer"))]).find(
    (r) => r.kind === "assistant",
  );
  assert.ok(finalReply);
  assert.equal(shouldCompactSender(finalReply, undefined), false);
  const ctx = { projectId, owner: workerRef, conversationId: 1 };
  assert.equal(toolInspectorRequest(tool, ctx).owner, ctx.owner);
});

test("Read/Bash + task before Ask User flushes as visible work group before decision and Edit after; second grouping pass never reorders or swallows", () => {
  const q = {
    ...questionItem,
    id: QuestionId.from(303),
  };
  const qid = String(q.id);
  const items: TranscriptItem[] = [
    user(1, "开始处理"),
    assistant(2, call("r", "read"), call("b", "bash", { command: "npm test" })),
    result(3, "r"),
    result(4, "b", "bash"),
    entry(5, "eevee.task-notification", undefined, {
      taskId: "task-505",
      command: "node bg.mjs",
      status: "completed",
    }),
    assistant(6, call("ask-303", "ask_user", { questions: q.items })),
    result(
      7,
      "ask-303",
      "ask_user",
      false,
      { questionId: qid, status: "pending" },
      `Question ${qid} · pending.`,
    ),
    assistant(8, call("edit-9", "edit", { path: "src/a.ts" })),
    result(9, "edit-9", "edit"),
  ];
  const rows = chat(items);
  const kinds = rows.map((r) => (r.kind === "process" ? `process:${r.category}` : r.kind));
  assert.deepEqual(kinds, ["user", "process:work", "process:decision", "process:work"]);

  const firstWork = rows[1];
  const decision = rows[2];
  const lastWork = rows[3];
  if (firstWork?.kind !== "process" || decision?.kind !== "process" || lastWork?.kind !== "process")
    assert.fail("expected work/decision/work");

  assert.deepEqual(
    visibleWorkSteps(firstWork.steps).map((s) =>
      s.kind === "tool" ? `tool:${s.name}` : s.kind === "task" ? "task" : s.kind,
    ),
    ["tool:read", "tool:bash", "task"],
    "Read, Bash and task all stay visible before Ask User",
  );
  assert.deepEqual(
    decision.steps.map((s) => (s.kind === "tool" ? s.name : s.kind)),
    ["ask_user"],
    "decision group contains only the decision tool, never swallowed work steps",
  );
  assert.deepEqual(
    visibleWorkSteps(lastWork.steps).map((s) => (s.kind === "tool" ? s.name : s.kind)),
    ["edit"],
  );
  assert.equal(targetRow(rows, 3), firstWork);
  assert.equal(targetRow(rows, 5), firstWork);
  assert.equal(targetRow(rows, 9), lastWork);

  const twice = groupConversationRows(rows);
  assert.deepEqual(
    twice.map((r) => r.key),
    rows.map((r) => r.key),
    "second groupConversationRows pass keeps identical order",
  );
  const twiceSteps = twice.flatMap((r) => (r.kind === "process" ? r.steps.map((s) => s.key) : []));
  const onceSteps = rows.flatMap((r) => (r.kind === "process" ? r.steps.map((s) => s.key) : []));
  assert.deepEqual(twiceSteps, onceSteps, "second pass never duplicates or reorders steps");
  assert.deepEqual(reconcileProcessRows(rows, twice), rows);
});

test("non-adjacent answered notice separated by visible body or work keeps 回到原决策 entry", () => {
  const qid = "q-404";
  const rows = chat([
    assistant(1, call("ask-404", "ask_user", { questions: [{ question: "何时放量？" }] })),
    result(
      2,
      "ask-404",
      "ask_user",
      false,
      { questionId: qid, status: "pending" },
      `Question ${qid} · pending.`,
    ),
    assistant(3, text("中间插入了真实说明正文")),
    notice(4, {
      type: "question_answered",
      questionId: qid,
      questions: ["何时放量？"],
      answers: ["周五"],
    }),
  ]);
  const n = rows.find((r) => r.kind === "notice" && r.source === "answered");
  assert.ok(n?.kind === "notice");
  assert.equal(n.hasAskCard, true);
  assert.equal(Boolean(n.redundantAnswered), false);
});
