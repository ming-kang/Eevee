import assert from "node:assert/strict";
import { test } from "node:test";
import { type EntryModelMessagePayload, formatCompaction, type LiveState } from "@eevee/protocol";
import { chatTail } from "./chat-work.ts";
import { contextUsage } from "./context-meter.ts";
import { livePhaseLabel } from "./run-feedback.ts";
import { stepTarget } from "./step-target.ts";
import { projectA } from "./test-projects.ts";
import {
  latestRouterContinueKey as continueKey,
  firstReadableKey,
  formatMessageTime,
  isGroupedMessage,
  isThoughtStep,
  isToolStep,
  messageSpeaker,
  reduceTranscript as reduce,
  reduceSettledTranscript as settledOf,
  silenceBackgroundCoordination,
  splitLiveTranscript,
  stoppedBetweenReplies,
  type ToolStep,
  type TranscriptItem,
  turnAfter,
} from "./transcript.ts";
import {
  findMatches,
  focusRow,
  focusRowKey,
  buildQuotedTargets as quotedTargets,
} from "./transcript-targets.ts";
import { cleanOutput, diffStats, toolAction, toolSummary } from "./transcript-tools.ts";
import { BREAK, visibleText } from "./visible-text.ts";
import {
  chatWorkOpen,
  lastLine,
  stepChanges,
  stepHeading,
  stepStatus,
  summarizeWork,
} from "./work-summary.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

type LiveSpec = {
  busy?: boolean;
  timestamp?: number;
  partialText?: string;
  partialThinking?: string;
  partialToolCalls?: { id: string; name: string; arguments?: Record<string, unknown> }[];
  activeTools?: unknown[];
  nestedTools?: unknown[];
};
const live = (p: LiveSpec = {}): LiveState => {
  const content = [
    ...(p.partialThinking ? [{ type: "thinking", thinking: p.partialThinking }] : []),
    ...(p.partialText ? [{ type: "text", text: p.partialText }] : []),
    ...(p.partialToolCalls ?? []).map((call) => ({
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: call.arguments ?? {},
    })),
  ];
  return {
    ...(p.busy === false ? {} : { run: { taskId: 1, inputs: [], turns: 0 } }),
    ...(content.length
      ? {
          generation: {
            attempt: 1,
            message: { role: "assistant", content, timestamp: p.timestamp },
          },
        }
      : {}),
    ...(p.activeTools ? { tools: p.activeTools } : {}),
    ...(p.nestedTools ? { nestedTools: p.nestedTools } : {}),
  } as unknown as LiveState;
};
const abortedRun: LiveState = {
  runFailure: { taskId: 1, inputs: [], reason: "aborted" },
} as unknown as LiveState;
type Msg = EntryModelMessagePayload;
type P = Partial<Msg>;
const e = (id: number, model: Msg[], kind = "message") => ({
  id,
  conversationId: 1,
  kind,
  model,
});
const c = (id: string, name: string, args = {}) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const u = (c: unknown, x: P = {}): Msg => ({ role: "user", content: c, ...x });
const a = (c: unknown, x: P = {}): Msg => ({ role: "assistant", content: c, ...x });
const r = (id: string, c: unknown, x: P = {}): Msg => ({
  role: "toolResult",
  toolCallId: id,
  content: c,
  ...x,
});
const stepsOf = (item?: TranscriptItem): ToolStep[] =>
  item?.kind === "worked" ? item.steps.filter(isToolStep) : [];
const u0 = u("Check the release", { timestamp: 1000 });
const reply = a("Release is ready. Release notes follow.", { timestamp: 5500 });

test("Durable message keys and text survive multiple messages per entry and a streaming tail", () => {
  const text = "  **answer**\n\n- detail\n";
  const thought = { type: "thinking", thinking: "private" };
  const rows = reduce(
    [
      e(19, [u0], "pi.user"),
      e(37, [a([thought, { type: "text", text }], { stopReason: "stop" })], "pi.assistant"),
      e(42, [u0, u("second")], "pi.user"),
    ],
    live({ partialText: "streaming" }),
  );
  assert.deepEqual(
    rows.flatMap((row) =>
      row.kind === "user" || (row.kind === "assistant" && !row.streaming)
        ? [[row.key, row.text]]
        : [],
    ),
    [
      ["19:0", "Check the release"],
      ["37:0", text],
      ["42:0", "Check the release"],
      ["42:1", "second"],
    ],
  );
  assert.ok(rows.some((row) => row.key === "streaming"));
});

test("only settled, linkable exchanges carry an original entry ID for marking", () => {
  const rows = reduce(
    [
      e(19, [u0], "pi.user"),
      e(37, [a("Done", { stopReason: "stop" })], "pi.assistant"),
      e(38, [u([{ type: "image", mimeType: "image/png", data: "AAAA" }])], "pi.user"),
      e(42, [u0, u("second")], "pi.user"),
      e(43, [u0], "eevee.notice"),
      e(44, [u0], "synthetic"),
      e(45, [a([{ type: "thinking", thinking: "private" }])], "pi.assistant"),
      e(46, [a("partial", { stopReason: "aborted" })], "pi.assistant"),
      e(47, [a("failed", { stopReason: "error" })], "pi.assistant"),
      e(48, [a([{ type: "text", text: "working" }, c("read", "read")])], "pi.assistant"),
      e(49, [a("failed", { errorMessage: "Offline" })], "pi.assistant"),
      e(50, [a("synthetic")], "synthetic"),
      e(51, [a("wrong role")], "pi.user"),
      e(52, [a("failed", { isError: true })], "pi.assistant"),
    ],
    live({ partialText: "streaming" }),
  );
  assert.deepEqual(
    rows.flatMap((row) =>
      "markEntryId" in row && row.markEntryId !== undefined ? [[row.key, row.markEntryId]] : [],
    ),
    [
      ["19:0", 19],
      ["37:0", 37],
      ["38:0", 38],
    ],
  );
});

const report = (id: number, ...reports: [string, string][]) => ({
  ...e(id, [u("Worker reply")], "eevee.notice"),
  data: {
    type: "worker_replies",
    replies: reports.map(([ticketId, title]) => ({
      ticketId,
      title,
      body: "Done.",
      status: "replied",
      workerId: "w-1",
      editedPaths: [],
    })),
  },
});
test("a date divider appears once when the local day changes between user turns", () => {
  const at1am = new Date(2026, 11, 23, 9).getTime();
  const at1pm = new Date(2026, 11, 23, 15).getTime();
  const at2am = new Date(2026, 11, 24, 9).getTime();
  const { finalItems } = settledOf([
    e(1, [u("first", { timestamp: at1am })], "pi.user"),
    e(2, [a("answer 1", { timestamp: at1am + 1000 })], "pi.assistant"),
    e(3, [u("second", { timestamp: at1pm })], "pi.user"),
    e(4, [u("third", { timestamp: at2am })], "pi.user"),
  ]);
  assert.deepEqual(
    finalItems.flatMap((item) => (item.kind === "date" ? [item.date] : [])),
    ["2026-12-24"],
  );
  assert.ok(!JSON.stringify(finalItems).includes("eevee.date-anchor"));
});

test("the first visible Router answer starts the new local day, not the next prompt", () => {
  const midnight = new Date(2026, 11, 1).getTime();
  const entries = [
    e(1, [u("Last night", { timestamp: midnight - 12000 })], "pi.user"),
    e(2, [a("First answer", { timestamp: midnight + 10000 })], "pi.assistant"),
    e(3, [u("Another question", { timestamp: midnight + 20000 })], "pi.user"),
    e(4, [a("Another answer", { timestamp: midnight + 30000 })], "pi.assistant"),
  ];
  assert.deepEqual(
    reduce(entries).map((row) => row.key),
    ["1:0", "date:2026-12-01", "2:0", "3:0", "4:0"],
  );
  assert.deepEqual(
    reduce(entries.slice(1)).map((row) => row.key),
    ["2:0", "3:0", "4:0"],
    "a new history window does not inherit a date across a gap",
  );
});

test("a streamed midnight reply and a replayed tool tail agree about the day boundary", () => {
  const midnight = new Date(2026, 0, 1).getTime();
  const entries = [
    e(1, [u("Check", { timestamp: midnight - 300 })], "pi.user"),
    e(2, [a([c("look", "read")], { timestamp: midnight - 100 }), r("look", "ok")], "pi.assistant"),
  ];
  const before = settledOf(entries);
  const frame = splitLiveTranscript(before, live({ partialText: "Done", timestamp: midnight }));
  assert.deepEqual(
    frame.tail.map((item) => item.kind),
    ["worked", "date", "assistant"],
  );
  const group = frame.tail[0];
  assert.ok(group?.kind === "worked" && !group.autoOpen);
  const committed = settledOf([
    ...entries,
    e(
      3,
      [
        a([{ type: "text", text: "Done" }, c("next", "read")], { timestamp: midnight }),
        r("next", "ok"),
      ],
      "pi.assistant",
    ),
  ]);
  const next = splitLiveTranscript(
    committed,
    live({ partialText: "Next", timestamp: midnight + 1000 }),
  );
  assert.deepEqual(
    [...next.prefix, ...next.tail].map((row) => row.key),
    ["1:0", "worked:look", "date:2026-01-01", "3:0", "worked:next", "streaming"],
  );
});

test("silent activity and non-dialogue attempts cannot leave an orphaned date", () => {
  const midnight = new Date(2026, 11, 1).getTime();
  const entries = [
    e(1, [u("Yesterday", { timestamp: midnight - 1 })], "pi.user"),
    e(2, [u("Worker report", { timestamp: midnight })], "eevee.notice"),
    e(3, [a([c("end", "end_turn")], { timestamp: midnight }), r("end", "ok")], "pi.assistant"),
    e(4, [a("", { timestamp: midnight })], "pi.assistant"),
    e(5, [a("Failed attempt", { stopReason: "error", timestamp: midnight })], "pi.assistant"),
    e(6, [a("Stopped", { stopReason: "aborted", timestamp: midnight })], "pi.assistant"),
  ];
  const rows = reduce(entries, live({ partialThinking: "Thinking", timestamp: midnight }));
  assert.ok(!rows.some((item) => item.kind === "date"));
  assert.deepEqual(
    reduce([...entries, e(7, [u("Today", { timestamp: midnight + 1000 })], "pi.user")])
      .slice(-2)
      .map((item) => item.key),
    ["date:2026-12-01", "7:0"],
  );
});

test("worker reply notices show durable text outside chat and stay silent in chat", () => {
  const [notice] = reduce([report(1, ["t-1", "Sample"])]);
  assert.ok(notice?.kind === "notice");
  assert.equal(notice.text, "Worker reply");
  assert.deepEqual(silenceBackgroundCoordination([notice]), []);
});

test("a finished background task shows its command and outcome, not the note written for the model", () => {
  const data = { taskId: "task-7", command: "npm test", status: "failed", exitCode: 1 };
  const [notice] = reduce([
    { ...e(1, [u("Background task task-7 failed with code 1.")], "eevee.task-notification"), data },
  ]);
  assert.ok(notice?.kind === "notice");
  assert.equal(notice.text, "npm test");
  assert.deepEqual(notice.task, data);
  assert.equal(findMatches([notice], "退出码 1", "zh-CN")[0]?.key, notice.key);
  assert.deepEqual(findMatches([notice], "后台任务失败", "zh-CN"), []);
  assert.deepEqual(findMatches([notice], "model"), []);
});

test("background coordination is silent in chat while user turns and real replies keep their work", () => {
  const notice = (id: number, body: string, data?: unknown) => ({
    ...e(id, [u(body)], "eevee.notice"),
    ...(data ? { data } : {}),
  });
  const work = (id: number, callId: string, name: string, reply?: string) => [
    e(id, [a([c(callId, name)])]),
    e(id + 100, [r(callId, "ok")]),
    ...(reply ? [e(id + 200, [a(reply)])] : []),
  ];
  const items = reduce([
    e(1, [u0]),
    ...work(2, "start", "worker", "Started the check."),
    report(3, ["t-1", "Sample"]),
    ...work(4, "progress", "ticket"),
    notice(5, "Which version?", {
      type: "ticket_message",
      body: "Which version?",
      ticketId: "t-1",
      workerId: "w-7",
    }),
    ...work(6, "send", "worker", "I checked both builds; staying with the release build."),
    notice(7, "The user answered your question", {
      type: "question_answered",
      questionId: "q-9",
      questions: ["Which build?"],
      answers: ["Release"],
    }),
    ...work(8, "read2", "report"),
  ]);
  const answered = items.find((item) => item.kind === "notice" && item.questionId);
  assert.equal(answered?.kind === "notice" ? answered.questionId : undefined, "q-9");
  const visible = silenceBackgroundCoordination(items);
  assert.deepEqual(
    visible.map((item) => item.kind),
    ["user", "worked", "assistant", "worked", "assistant"],
  );
  assert.deepEqual(
    visible.flatMap((item) => (item.kind === "assistant" ? [item.text] : [])),
    ["Started the check.", "I checked both builds; staying with the release build."],
  );
  assert.deepEqual(
    visible.flatMap((item) => (item.kind === "worked" ? item.steps.map((s) => s.key) : [])),
    ["start"],
  );
});

test("a turn with a user message shows all its work and names the tickets it answers, in either order", () => {
  const mixed = reduce([
    e(1, [u0], "pi.user"),
    report(2, ["t-1", "Sample"]),
    e(3, [a([c("read-mid", "read", { path: "README.md" })])], "pi.assistant"),
    e(4, [r("read-mid", "ok")], "pi.tool-result"),
    e(5, [a("Answer for the user")], "pi.assistant"),
    report(6, ["t-2", "Later"]),
  ]);
  const trailing = mixed.at(-1);
  assert.ok(trailing?.kind === "notice");
  const visible = silenceBackgroundCoordination(mixed);
  assert.deepEqual(
    visible.map((item) => item.kind),
    ["user", "worked", "assistant"],
  );
  assert.deepEqual(
    visible.flatMap((item) => (item.kind === "worked" ? item.steps.map((step) => step.key) : [])),
    ["read-mid"],
  );
  const answer = visible.findLast((item) => item.kind === "assistant");
  const ticketsOf = (item: typeof answer) =>
    item?.kind === "assistant" ? item.sources?.map(({ ticketId }) => ticketId) : undefined;
  assert.deepEqual(ticketsOf(answer), ["t-1"]);

  const read = (id: number, key: string) => [
    e(id, [a([c(key, "read", { path: "README.md" })])], "pi.assistant"),
    e(id + 1, [r(key, "ok")], "pi.tool-result"),
  ];
  const workerFirst = silenceBackgroundCoordination(
    reduce([
      report(1, ["t-1", "Sample"]),
      ...read(2, "read-early"),
      e(4, [u0], "pi.user"),
      ...read(5, "read-late"),
      e(7, [a("Answer for both")], "pi.assistant"),
    ]),
  );
  assert.deepEqual(
    workerFirst.map((item) => item.kind),
    ["worked", "user", "worked", "assistant"],
  );
  assert.deepEqual(ticketsOf(workerFirst.at(-1)), ["t-1"]);

  const separate = silenceBackgroundCoordination(
    reduce([
      report(1, ["t-1", "Sample"]),
      ...read(2, "read-quiet"),
      e(4, [a([c("end", "end_turn")]), r("end", "ok")], "pi.assistant"),
      e(5, [u0], "pi.user"),
      e(6, [a("Only for the user")], "pi.assistant"),
    ]),
  );
  assert.deepEqual(
    separate.map((item) => item.kind),
    ["user", "assistant"],
  );
  assert.equal(ticketsOf(separate.at(-1)), undefined);
});

test("a stop while a command runs is shown once, until the next run starts", () => {
  const command = [e(1, [u0]), e(2, [a([c("run", "bash", { command: "npm test" })])])];
  assert.equal(stoppedBetweenReplies(reduce(command), abortedRun), true);
  assert.equal(stoppedBetweenReplies(reduce(command), undefined), false);
  assert.equal(stoppedBetweenReplies(reduce(command), live({ busy: true })), false);
  const partial = reduce([e(1, [u0]), e(2, [a("Partial", { stopReason: "aborted" })])]);
  assert.equal(stoppedBetweenReplies(partial, abortedRun), false);
});

test("a reply to Worker reports names their tickets once, also while it streams in after them", () => {
  const question = {
    ...e(3, [u("Which model?")], "eevee.notice"),
    data: {
      type: "ticket_message",
      body: "Which model?",
      ticketId: "t-5",
      workerId: "w-5",
    },
  };
  const origins = (items: ReturnType<typeof silenceBackgroundCoordination>) =>
    items.flatMap((item) =>
      item.kind === "assistant" ? [item.sources?.map(({ ticketId }) => ticketId)] : [],
    );
  const silent = [e(4, [a([c("end", "end_turn")])]), e(5, [r("end", "ok")])];
  const settled = reduce([
    e(1, [u0, reply]),
    report(2, ["t-1", "CSV"], ["t-1", "CSV"], ["t-2", "Tests"]),
    question,
    e(6, [a([{ type: "text", text: "Checking." }, c("read", "report")]), r("read", "ok")]),
    e(7, [a("Both are ready.")]),
    e(8, [u("Thanks"), a("Anytime.")]),
  ]);
  const visible = silenceBackgroundCoordination(settled);
  assert.deepEqual(origins(visible), [undefined, undefined, ["t-1", "t-2", "t-5"], undefined]);
  const labelled = visible.find((item) => item.kind === "assistant" && item.sources);
  assert.ok(labelled?.kind === "assistant" && labelled.text === "Both are ready.");
  assert.equal(labelled.sources?.[0]?.title, "CSV");
  assert.equal(isGroupedMessage(visible[1], labelled), false);

  assert.deepEqual(
    origins(
      silenceBackgroundCoordination(
        reduce([report(2, ["t-1", "CSV"]), ...silent, question, e(9, [a("I will ask.")])]),
      ),
    ),
    [["t-5"]],
  );

  const before = reduce([e(1, [u0, reply]), report(2, ["t-1", "CSV"])]);
  const streaming = reduce([], live({ partialText: "Ready" }));
  assert.deepEqual(origins(silenceBackgroundCoordination(streaming, turnAfter(before))), [["t-1"]]);
});

test("a worker knock with piggybacked replies reuses the notice text and exact reply links on one card", () => {
  const modelText = [
    "[Worker message: w-1 on t-1] Knocker\n\nAPI shape is ready; interface first.",
    "---",
    "[Worker reply: w-2 on t-1] Backend A:\n\nBackend A verified.\n\nReply link: [eevee:w-2/m-44](eevee:w-2/m-44)\n\nEdited (edit/write): a.ts",
    "[Worker reply: w-3 on t-1] Backend B:\n\nBackend B verified.\n\nReply link: [eevee:w-3/m-45](eevee:w-3/m-45)",
    "[Worker reply: w-2 on t-1] Backend A:\n\nFollow-up detail from A.\n\nReply link: [eevee:w-2/m-46](eevee:w-2/m-46)",
  ].join("\n\n");
  const knock = {
    ...e(10, [u(modelText)], "eevee.notice"),
    data: {
      type: "ticket_message",
      ticketId: "t-1",
      workerId: "w-1",
      body: "API shape is ready; interface first.",
      replies: [
        {
          ticketId: "t-1",
          title: "Backend A",
          body: "Backend A verified.",
          status: "replied",
          workerId: "w-2",
          answerEntryId: 44,
          editedPaths: ["a.ts"],
        },
        {
          ticketId: "t-1",
          title: "Backend B",
          body: "Backend B verified.",
          status: "replied",
          workerId: "w-3",
          answerEntryId: 45,
          editedPaths: [],
        },
        {
          ticketId: "t-1",
          title: "Backend A",
          body: "Follow-up detail from A.",
          status: "replied",
          workerId: "w-2",
          answerEntryId: 46,
          editedPaths: [],
        },
      ],
    },
  };
  const plain = reduce([
    {
      ...e(9, [u("plain knock")], "eevee.notice"),
      data: { type: "ticket_message", ticketId: "t-1", workerId: "w-1", body: "Just a question" },
    },
  ]);
  assert.deepEqual(
    plain.map((item) => (item.kind === "notice" ? [item.key, item.from, item.text] : item.kind)),
    [["9:0", "w-1", "Just a question"]],
  );

  const raw = reduce([knock, e(11, [a("Picked up the whole batch.")])]);
  assert.equal(raw.length, 2);
  const notice = raw[0];
  assert.ok(notice?.kind === "notice");
  assert.equal(notice.key, "10:0");
  assert.equal(notice.from, undefined);
  assert.equal(notice.text, modelText);
  assert.match(notice.text, /Edited \(edit\/write\): a\.ts/);
  assert.ok(notice.text.includes("[eevee:w-2/m-44](eevee:w-2/m-44)"));
  assert.ok(notice.text.includes("[eevee:w-3/m-45](eevee:w-3/m-45)"));
  assert.ok(notice.text.includes("[eevee:w-2/m-46](eevee:w-2/m-46)"));
  assert.deepEqual(notice.sources, [{ ticketId: "t-1" }]);
  assert.deepEqual(
    findMatches(raw, "Follow-up detail from A.").map((match) => match.key),
    ["10:0"],
  );

  const silentTurn = [
    e(20, [a([c("end", "end_turn")])], "pi.assistant"),
    e(21, [r("end", "Turn ended silently.")], "pi.tool"),
  ];
  const withSilent = reduce([knock, ...silentTurn]);
  assert.deepEqual(silenceBackgroundCoordination(withSilent), []);

  const chat = silenceBackgroundCoordination(raw);
  assert.deepEqual(
    chat.map((item) => item.kind),
    ["worked", "assistant"],
  );
  const answer = chat[1];
  assert.deepEqual(
    answer?.kind === "assistant" ? answer.sources?.map(({ ticketId }) => ticketId) : [],
    ["t-1"],
  );

  const revealed = silenceBackgroundCoordination(raw, undefined, "10:0");
  assert.deepEqual(
    revealed.map((item) => item.key),
    ["10:0", "11:0"],
  );
});

test("a batched worker_replies notice shows every body and attributes every ticket once", () => {
  const batch = {
    ...e(
      4,
      [
        u(
          "[Worker reply: w-8 on t-8] One:\n\nFirst body\n\n[Worker reply: w-9 on t-9] Two:\n\nSecond body",
        ),
      ],
      "eevee.notice",
    ),
    data: {
      type: "worker_replies",
      replies: [
        {
          ticketId: "t-8",
          title: "One",
          body: "First body",
          status: "replied",
          workerId: "w-8",
          answerEntryId: 61,
          editedPaths: [],
        },
        {
          ticketId: "t-9",
          title: "Two",
          body: "Second body",
          status: "replied",
          workerId: "w-9",
          answerEntryId: 62,
          editedPaths: [],
        },
      ],
    },
  };
  const raw = reduce([
    batch,
    e(5, [a([c("end", "end_turn")])]),
    e(6, [r("end", "ok")]),
    e(7, [a("Both summarized.")]),
  ]);
  const notice = raw[0];
  assert.ok(notice?.kind === "notice");
  assert.match(notice.text, /First body/);
  assert.match(notice.text, /Second body/);
  assert.deepEqual(
    notice.sources?.map(({ ticketId }) => ticketId),
    ["t-8", "t-9"],
  );
  const chat = silenceBackgroundCoordination(raw);
  assert.deepEqual(
    chat.map((item) => item.kind),
    ["worked", "assistant"],
  );
  assert.deepEqual(
    chat[1]?.kind === "assistant" ? chat[1].sources?.map(({ ticketId }) => ticketId) : [],
    ["t-8", "t-9"],
  );
});

test("a screen reader can tell your messages and the Router's replies apart", () => {
  const speakers = (items: ReturnType<typeof reduce>) =>
    items.map((item) =>
      item.kind === "user" || item.kind === "assistant" ? messageSpeaker(item) : item.kind,
    );
  assert.deepEqual(speakers(reduce([e(1, [u("Ready?"), a("Ready.")])])), ["You", "Router"]);
  assert.deepEqual(speakers(reduce([], live({ partialText: "Rea" }))), [undefined]);
});

test("earlier-message requests track the oldest readable row, not a changing streaming tail", () => {
  const notes = [e(3, [a([c("tool", "read")])]), e(4, [r("tool", "ok")])];
  const old = e(1, [u("Old question")]);
  const current = e(5, [u("New question")]);
  const thought = live({ partialThinking: "Checking" });
  const start = reduce([current], thought);
  assert.equal(firstReadableKey(start, true), "5:0");
  assert.equal(firstReadableKey(reduce([...notes, current]), true), "5:0");
  assert.equal(firstReadableKey(reduce([old, ...notes, current], thought), true), "1:0");
  assert.equal(firstReadableKey(reduce([old, ...notes, current]), true), "1:0");
});

test("silent coordination is not readable in chat, so the Router transcript needs earlier history", () => {
  const coordination = [
    e(10, [u("Ticket t-1 [review] (Worker 2, w-1):\n\nDone.")], "eevee.notice"),
    ...Array.from({ length: 5 }, (_, index) => [
      e(11 + index * 2, [a([c(`list-${index}`, "ticket", { action: "list" })])]),
      e(12 + index * 2, [r(`list-${index}`, "- t-1 | [review]")]),
    ]).flat(),
    e(30, [a([c("end", "end_turn")])]),
    e(31, [r("end", "ok")]),
  ];
  const page = reduce(coordination.slice(1));
  assert.equal(firstReadableKey(silenceBackgroundCoordination(page), true), undefined);
  assert.equal(firstReadableKey(page, false), page[0]?.key);
  const earlier = reduce([e(1, [u0]), e(2, [reply]), ...coordination]);
  assert.equal(firstReadableKey(silenceBackgroundCoordination(earlier), true), "1:0");
});

test("annotation pairs are searchable alongside attached files without leaking source JSON into the chat", () => {
  const annotations = [
    {
      source: { kind: "message", ticketId: "t-17", conversationId: 7, key: "5:0" },
      excerpt: "图 6",
      feedback: "请复核",
    },
  ];
  const rows = reduce([
    {
      ...e(1, [u("expanded")], "eevee.input"),
      data: {
        text: "按新版",
        annotations,
        files: [{ kind: "workspace", workspace: "ws-1", path: "data.txt" }],
      },
    },
  ]);
  const user = rows[0];
  assert.ok(user?.kind === "user");
  assert.deepEqual(user.annotations, annotations);
  assert.equal(user.references?.[0]?.label, "data.txt");
  assert.equal(user.text, "按新版");
  assert.equal(findMatches(rows, "请复核").length, 1);
  assert.equal(findMatches(rows, "ticketId").length, 0);
});

test("background turns show file edits and shell commands while keeping coordination quiet", () => {
  const direct = [
    ["edit", { path: "src/a.ts" }],
    ["write", { path: "src/b.ts" }],
    ["bash", { command: "git status" }],
    ["powershell", { command: "Get-Location" }],
  ] as const;
  const entries = [
    e(1, [u("Ticket t-1 replied")], "eevee.notice"),
    e(
      2,
      [
        a([
          ...direct.map(([name], index) => c(`direct-${index}`, name, {})),
          c("t", "ticket", { action: "list" }),
          c("r", "read", { path: "README.md" }),
          c("end", "end_turn"),
        ]),
      ],
      "pi.assistant",
    ),
    ...[...direct.map((_, index) => `direct-${index}`), "t", "r", "end"].map((id, index) =>
      e(10 + index, [r(id, "ok")], "pi.tool"),
    ),
  ];
  const visible = silenceBackgroundCoordination(reduce(entries));
  assert.equal(visible.length, 1);
  assert.deepEqual(
    stepsOf(visible[0]).map(({ name }) => name),
    ["edit", "write", "bash", "powershell"],
  );
  assert.equal(visible[0]?.kind === "worked" && visible[0].autoOpen, false);

  const quiet = reduce([
    e(1, [u("Ticket t-1 replied")], "eevee.notice"),
    e(2, [a([c("t", "ticket", { action: "list" }), c("end", "end_turn")])], "pi.assistant"),
    e(3, [r("t", "ok"), r("end", "ok")], "pi.tool"),
  ]);
  assert.deepEqual(silenceBackgroundCoordination(quiet), []);
});

test("chat groups commands across hidden reports and silent turns, not across a revealed report", () => {
  const entries = [e(1, [u0])];
  const ids: string[] = [];
  for (const [i, count] of [1, 1, 1, 1, 3, 1, 1, 1, 1, 2, 1].entries()) {
    const calls = Array.from({ length: count }, (_, j) => c(`${i}-${j}`, "bash"));
    ids.push(...calls.map(({ id }) => id));
    calls.push(c(`end-${i}`, "end_turn"));
    entries.push(e(2 + i * 2, [a(calls), ...calls.map(({ id }) => r(id, "ok"))]));
    entries.push(e(3 + i * 2, [u("Worker replied")], "eevee.notice"));
  }
  const raw = reduce(entries);
  const chat = silenceBackgroundCoordination(raw);
  assert.deepEqual(
    chat.map(({ kind }) => kind),
    ["user", "worked"],
  );
  const work = chat[1];
  assert.ok(work?.kind === "worked");
  assert.deepEqual(
    work.steps.map(({ key }) => key),
    ids,
  );
  assert.equal(summarizeWork(work.steps), "Ran 14 commands");
  assert.equal(work.durationMs, undefined);
  assert.equal(raw.filter(({ kind }) => kind === "worked").length, 11);
  const join = chatTail(chat);
  const draft = reduce(
    [],
    live({
      partialToolCalls: [{ id: "editing", name: "edit", arguments: { path: "CHANGELOG.md" } }],
    }),
  );
  const active = join(silenceBackgroundCoordination(draft, turnAfter(raw)));
  assert.deepEqual(active.prefix, [chat[0]]);
  const editing = active.tail[0];
  assert.ok(editing?.kind === "worked" && editing.live);
  assert.equal(editing.key, work.key);
  assert.deepEqual(
    editing.steps.map(({ key }) => key),
    [...ids, "editing"],
  );
  assert.equal(work.steps.length, 14);
  const done = silenceBackgroundCoordination(
    reduce([
      ...entries,
      e(24, [a([c("editing", "edit", { path: "CHANGELOG.md" })]), r("editing", "ok")]),
    ]),
  );
  assert.equal(summarizeWork(stepsOf(done[1])), "Ran 14 commands, edited 1 file");
  assert.equal(done.length, 2);
  assert.deepEqual(
    silenceBackgroundCoordination(raw, undefined, "3:0").map(({ kind }) => kind),
    ["user", "worked", "notice", "worked"],
  );
});

test("only the matching disclosure opens and a tool link still finds the exact step after joining", () => {
  const note = { type: "thinking", thinking: "published note" };
  const raw = reduce([
    e(1, [u0, a([note, c("a", "bash")]), r("a", "first")]),
    e(2, [u("notice")], "eevee.notice"),
    e(3, [a([note, c("b", "bash")]), r("b", "second")]),
  ]);
  const chat = silenceBackgroundCoordination(raw);
  const work = chat[1];
  assert.ok(work?.kind === "worked");
  assert.deepEqual(
    work.steps.map(({ key }) => key),
    ["thought:1:1", "a", "thought:3:0", "b"],
  );
  assert.deepEqual(focusRow(chat, "tool:3:0:b"), { key: work.key, stepKey: "b" });
  const notes = findMatches(chat, "published note");
  assert.deepEqual(
    notes.map(({ key, groupKey }) => [key, groupKey]),
    [
      ["thought:1:1", work.key],
      ["thought:3:0", work.key],
    ],
  );
  assert.deepEqual(chatWorkOpen(work, false, false, notes[1]?.key), {
    tools: false,
    thoughts: true,
  });
  assert.deepEqual(chatWorkOpen(work, false, false, findMatches(chat, "second")[0]?.key), {
    tools: true,
    thoughts: false,
  });
  assert.deepEqual(chatWorkOpen(work, true, false, notes[0]?.key), { tools: true, thoughts: true });
  assert.deepEqual(chatWorkOpen(work, true, false), { tools: true, thoughts: false });
});

test("search follows thinking in a stable work group without adding it to body or quote targets", () => {
  const entries = [e(1, [u0, a([c("a", "read")]), r("a", "ok")])];
  const partialThinking = "public-note";
  const opening = silenceBackgroundCoordination(reduce(entries, live({ partialThinking })));
  const prose = silenceBackgroundCoordination(
    reduce(entries, live({ partialThinking, partialText: "answer" })),
  );
  const settled = silenceBackgroundCoordination(
    reduce([
      ...entries,
      e(2, [
        a([
          { type: "thinking", thinking: partialThinking },
          { type: "text", text: "answer" },
        ]),
      ]),
      e(3, [u("> public-note")]),
    ]),
  );
  assert.deepEqual(
    findMatches(opening, partialThinking).map(({ key }) => key),
    ["thought:streaming"],
  );
  assert.deepEqual(
    findMatches(prose, partialThinking).map(({ key }) => key),
    ["thought:streaming"],
  );
  assert.deepEqual(
    findMatches(settled, partialThinking).map(({ key }) => key),
    ["reply-thought:2:0", "3:0"],
  );
  assert.deepEqual(
    findMatches(settled, "answer").map(({ key }) => key),
    ["2:0"],
  );
  assert.equal(quotedTargets(settled, () => partialThinking).size, 0);
});

test("visible conversation, time, compaction and history boundaries stop a live join", () => {
  const before = silenceBackgroundCoordination(
    reduce([e(1, [u0, a([c("before", "bash")]), r("before", "ok")])]),
  );
  const join = chatTail(before);
  const draft = silenceBackgroundCoordination(
    reduce([], live({ partialToolCalls: [{ id: "after", name: "bash" }] })),
  );
  const boundaries: TranscriptItem[] = [
    ...reduce([e(3, [u("summary")], "pi.compaction")]),
    { kind: "user", key: "u", text: "another question" },
    { kind: "assistant", key: "a", text: "progress", interim: true },
    { kind: "date", key: "day", date: "2026-12-01" },
    { kind: "gap", key: "gap", after: 1, before: 3 },
  ];
  for (const boundary of boundaries) {
    const result = join([boundary, ...draft]);
    assert.equal(result.prefix, before);
    assert.deepEqual(result.tail, [boundary, ...draft]);
  }
  const thinking = join(
    silenceBackgroundCoordination(reduce([], live({ partialThinking: "public-note" }))),
  );
  assert.equal(thinking.tail.length, 1);
  const work = thinking.tail[0];
  assert.ok(work?.kind === "worked" && work.live && work.liveThinking === "public-note");
  assert.equal(work.steps, before[1]?.kind === "worked" && before[1].steps);
});

test("a stopped call or a model error breaks work even without accompanying text", () => {
  for (const stop of [
    a([c("own", "read")], { stopReason: "aborted" }),
    a("", { stopReason: "error", errorMessage: "503" }),
  ]) {
    const raw = reduce([e(1, [u0, a([c("before", "read")]), stop, a([c("after", "read")])])]);
    const chat = silenceBackgroundCoordination(raw);
    assert.deepEqual(
      stepsOf(chat[1]).map(({ key }) => key),
      ["before"],
    );
    assert.equal(stepsOf(chat.at(-1)).at(-1)?.key, "after");
  }
});

test("silent turns leave no placeholders; user tools stay folded while live thinking is visible", () => {
  const call = (id: string, name: string) => [a([c(id, name)]), r(id, "ok", { toolName: name })];
  const raw = reduce([
    e(1, [u0, ...call("r", "read"), ...call("end", "end_turn")]),
    e(2, [u("Report for review")], "eevee.notice"),
    e(3, [...call("w", "worker"), ...call("end2", "end_turn")]),
    e(4, [u("Another report")], "eevee.notice"),
    e(5, [...call("v", "worker"), a("Here is the completed paper.")]),
  ]);
  const visible = silenceBackgroundCoordination(raw);
  assert.deepEqual(
    visible.map((item) => item.kind),
    ["user", "worked", "assistant"],
  );
  const work = visible[1];
  assert.ok(work?.kind === "worked");
  assert.deepEqual(
    work.steps.map((step) => step.key),
    ["r"],
  );
  assert.equal(work.autoOpen, false);
  assert.equal(stepsOf(raw[1]).length, 2);
  const thinking = silenceBackgroundCoordination(
    reduce([e(1, [u0, ...call("t", "read")])], live({ partialThinking: "Following up" })),
  );
  assert.equal(thinking[1]?.kind === "worked" && thinking[1].autoOpen, false);
  assert.equal(thinking.length, 2);
  assert.equal(thinking[1]?.kind === "worked" && thinking[1].liveThinking, "Following up");
});

test("a tool-only turn keeps its work and live background thinking stays inside one follow-up row", () => {
  const userWork = reduce([e(1, [u0, a([c("a", "read")])]), e(2, [r("a", "ok")])]);
  assert.deepEqual(
    silenceBackgroundCoordination(userWork).map((item) => item.kind),
    ["user", "worked"],
  );
  const liveItems = reduce(
    [
      e(1, [u0]),
      e(2, [a(reply.content)]),
      report(3, ["t-1", "Sample"]),
      e(4, [a([c("b", "worker")])]),
    ],
    live({
      partialThinking: "Checking the report",
      activeTools: [{ callId: "b", name: "worker", status: "running", output: "" }],
    }),
  );
  const visible = silenceBackgroundCoordination(liveItems);
  assert.equal(
    visible.some((item) => item.kind === "worked" && item.key === "worked:b"),
    false,
  );
  const thinking = visible.at(-1);
  assert.ok(thinking?.kind === "worked" && thinking.followup && thinking.live);
  assert.equal(thinking.liveThinking, "Checking the report");
  assert.deepEqual(thinking.steps, []);
});

test("user continuation targets only the latest stopped or truncated reply while idle", () => {
  for (const stopReason of ["length", "aborted"]) {
    const settled = settledOf([
      e(1, [u0, reply]),
      e(2, [u("Again")]),
      e(3, [a(stopReason === "aborted" ? "" : reply.content, { stopReason })]),
      e(4, [u("Worker update")], "eevee.notice"),
    ]);
    assert.equal(continueKey(settled, undefined), "3:0");
    assert.equal(continueKey(settled, live({ busy: true })), undefined);
  }
  const stopped = settledOf([e(1, [u0]), e(2, [a("Done", { stopReason: "stop" })])]);
  assert.equal(continueKey(stopped, undefined), undefined);
  const tail = settledOf([e(1, [u0, reply]), e(2, [u0])]);
  assert.equal(continueKey(tail, undefined), undefined);
  assert.equal(continueKey(tail, abortedRun), undefined);
  const framed = settledOf([
    e(1, [u0]),
    e(2, [a("Partial", { stopReason: "length" })]),
    e(3, [u("framing")], "eevee.genui-check"),
  ]);
  assert.equal(continueKey(framed, undefined), "2:0");
  assert.equal(
    continueKey(settledOf([e(1, [u0]), e(2, [a("Partial", { stopReason: "aborted" })])]), {
      runFailure: { taskId: 1, inputs: [], reason: "provider_response" },
    } as unknown as LiveState),
    undefined,
  );
});

test("background compaction leaves the live response and tool phase visible", () => {
  const background = { taskId: 2, trigger: "threshold", blocking: false, attempt: 1 };
  const compactions = [background] as LiveState["compactions"];
  const generating = live({ partialText: "Checking now" });
  const tools = live({ activeTools: [{ status: "running" }] });
  assert.equal(livePhaseLabel({ ...generating, compactions }), "Generating");
  assert.equal(livePhaseLabel({ ...tools, compactions }), "Running tools");
  assert.equal(livePhaseLabel({ ...live(), compactions }), "Waiting for model");
  assert.equal(
    livePhaseLabel({
      ...generating,
      compactions: [{ ...background, trigger: "manual" }] as LiveState["compactions"],
    }),
    "Generating",
  );
  assert.equal(
    livePhaseLabel({
      ...live(),
      compactions: [
        background,
        { ...background, taskId: 3, blocking: true },
      ] as LiveState["compactions"],
    }),
    "Compacting",
  );
});

test("the meter discards old usage only once the summary is placed and counts the retained tail once", () => {
  const text = (value: string) => [{ type: "text", text: value }];
  const before = [
    e(1, [u("discarded", { timestamp: 1 })]),
    e(3, [u("keep", { timestamp: 2 })]),
    e(4, [a(text("done"), { timestamp: 3, usage: { totalTokens: 350_000 } })]),
  ];
  const summary = { ...e(5, [u("abc", { timestamp: 3 })], "pi.compaction"), head: 3 };
  const extra = e(6, [u("def", { timestamp: 4 })]);
  assert.equal(contextUsage(before), 350_000);
  assert.equal(contextUsage([...before, summary, extra]), 6);
  assert.equal(contextUsage([...before.slice(2), summary, extra]), undefined);
  const reply = e(7, [a(text("new"), { timestamp: 5, usage: { totalTokens: 120 } })]);
  assert.equal(contextUsage([...before.slice(2), summary, extra, reply]), 120);
  const newer = { ...e(8, [u("abc", { timestamp: 6 })], "eevee.compaction"), head: 4 };
  assert.equal(contextUsage([...before, summary, extra, reply, newer]), 5);
});

test("compaction shows the body of native and cached summaries without their envelopes", () => {
  const body = "## Progress\n\nRelease checked.";
  for (const summary of [body, formatCompaction(body, [])]) {
    const content = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`;
    for (const kind of ["pi.compaction", "eevee.compaction"]) {
      const [item] = reduce([e(1, [u(content)], kind)]);
      assert.ok(item?.kind === "compaction");
      assert.equal(item.text, body);
    }
  }
});

test("Router and Worker history share localized actions and a single work summary", () => {
  const cases = [
    [
      { action: "browse", date: "2026-03", ticketId: "t-1", query: "ignored" },
      "Browsed history",
      "正在浏览历史记录",
      "2026-03 · t-1",
    ],
    [
      { action: "search", query: "sidebar", ticketId: "t-1", from: "2026-03-01" },
      "Searched history for “sidebar”",
      "正在搜索历史记录",
      "t-1 · From 2026-03-01",
    ],
    [
      { action: "read", range: "12..17", ticketId: "ignored" },
      "Read history",
      "正在读取历史记录",
      "12..17",
    ],
    [
      { action: "search", workerId: "w-1", query: "test", to: 18 },
      "Searched history for “test”",
      "正在搜索历史记录",
      "#1–18",
    ],
    [
      { action: "read", workerId: "w-1", from: 12, to: 17, offset: 5 },
      "Read history",
      "正在读取历史记录",
      "w-1 · 12..17",
    ],
  ] as const;
  const steps = cases.map(([args, label, running, detail], index) => {
    const step: ToolStep = {
      key: String(index),
      name: "history",
      args,
      output: "",
      status: "done",
    };
    assert.deepEqual(stepHeading(step), { label, detail, mono: false });
    assert.equal(toolAction("history", { args, status: "running" }, "zh-CN"), running);
    return step;
  });
  assert.equal(summarizeWork(steps), "Checked history");
  assert.equal(summarizeWork(steps, 3, "zh-CN"), "查看历史");
});

test("history mark changes are distinct from history reads in tool headings and work summaries", () => {
  const steps = ["mark", "unmark"].map(
    (action): ToolStep => ({
      key: action,
      name: "history",
      args: { action },
      output: "",
      status: "done",
    }),
  );
  assert.deepEqual(
    steps.map((step) => stepHeading(step).label),
    ["Marked message", "Removed message mark"],
  );
  assert.deepEqual(
    steps.map((step) => toolAction(step.name, { ...step, status: "running" }, "zh-CN")),
    ["正在标记消息", "正在移除消息标记"],
  );
  assert.equal(summarizeWork(steps), "Marked message, removed message mark");
});

test("semantic tool summaries and progressive labels, representative per verb", () => {
  const cases = [
    ["write", { path: "a.md", content: "private body" }, "Wrote a.md", "a.md"],
    [
      "grep",
      { pattern: "needle", path: "src", glob: "*.ts" },
      "Searched needle",
      "needle · src · *.ts",
    ],
    ["find", { pattern: "*.ts", path: "src" }, "Found files", "*.ts · src"],
    ["ls", {}, "Listed directory", "."],
    ["tasks", { action: "kill", taskId: "task-1" }, "Requested task stop", "task-1"],
    [
      "mcp__docs__read_page",
      { path: "guide" },
      "Called read_page on docs",
      "docs / read page · guide",
    ],
  ] as const;
  for (const [name, args, action, summary] of cases) {
    assert.equal(toolAction(name, { args }), action);
    assert.equal(toolSummary({ key: name, name, args, output: "", status: "done" }), summary);
  }
  const tenses = [
    ["read", "Reading file", "Read file"],
    ["edit", "Editing file", "Edited file"],
    ["bash", "Running shell command", "Ran shell command"],
    ["write", "Writing file", "Wrote file"],
    ["grep", "Searching file contents", "Searched file contents"],
    ["mcp__docs__read_page", "Calling read_page on docs", "Called read_page on docs"],
  ] as const;
  for (const [name, doing, done] of tenses) {
    assert.equal(toolAction(name, { status: "running" }), doing);
    assert.equal(toolAction(name, { status: "done" }), done);
  }
  assert.equal(
    toolAction("read", { args: { path: "src/deep/file.ts" }, status: "running" }),
    "Reading file.ts",
  );
  assert.equal(
    toolAction("edit", { args: { path: "src\\deep\\file.ts" }, status: "done" }),
    "Edited file.ts",
  );
});

test("model operation labels and summaries identify the acted-on Ticket, Worker, or request", () => {
  const cases = [
    ["ticket", { action: "list" }, "Listed tickets", ""],
    ["ticket", { action: "open", content: "# Verify input" }, "Created ticket", ""],
    ["ticket", { action: "open", ticketId: "t-1" }, "Reopened ticket", "t-1"],
    ["read", { path: "eevee:t-1" }, "Read ticket", "eevee:t-1"],
    ["ticket", { action: "edit", ticketId: "t-1" }, "Edited ticket", "t-1"],
    ["ticket", { action: "close", ticketId: "t-1" }, "Closed ticket", "t-1"],
    [
      "worker",
      { action: "start", ticketId: "t-1", title: "Edge check" },
      "Started Worker",
      "t-1 · Edge check",
    ],
    [
      "worker",
      { action: "send", workerId: "w-7", message: "Use release" },
      "Sent to Worker",
      "w-7 · Use release",
    ],
    ["worker", { action: "close", workerId: "w-7" }, "Requested Worker closure", "w-7"],
    ["read", { path: "eevee:w-7" }, "Read Worker", "eevee:w-7"],
    ["message_router", { message: "Which build?" }, "Messaged Router", "Which build?"],
    [
      "ask_user",
      {
        kind: "question",
        ticketId: "t-1",
        questions: [{ question: "Which build?" }, { question: "Which channel?" }],
      },
      "Asked you",
      "t-1 · Which build?",
    ],
  ] as const;
  for (const [name, args, action, summary] of cases) {
    assert.equal(toolAction(name, { args }), action, `${name} ${JSON.stringify(args)}`);
    assert.equal(
      toolSummary({ key: name, name, args, output: "", status: "done" }),
      summary,
      `${name} ${JSON.stringify(args)}`,
    );
  }
  assert.equal(toolAction("report", { args: { action: "save" } }), undefined);
  const progressive = [
    ["ticket", { action: "open" }, "Opening ticket"],
    ["ticket", { action: "edit" }, "Editing ticket"],
    ["ticket", { action: "close" }, "Closing ticket"],
    ["worker", { action: "start" }, "Starting Worker"],
    ["worker", { action: "send" }, "Sending to Worker"],
    ["worker", { action: "close" }, "Closing Worker"],
    ["read", { path: "eevee:w-7" }, "Reading Worker"],
    ["message_router", {}, "Messaging Router"],
    ["ask_user", { kind: "question" }, "Asking you"],
  ] as const;
  for (const [name, args, label] of progressive) {
    assert.equal(toolAction(name, { args, status: "running" }), label);
  }
});

test("step headings and outcomes are localized, including file names and nested tool calls", () => {
  const step = (name: string, extra = {}) => ({
    key: "1",
    name,
    output: "",
    status: "done" as const,
    ...extra,
  });
  assert.deepEqual(
    stepHeading(step("read", { args: { path: "src/csv.ts", offset: 3, limit: 4 } }), "zh-CN"),
    { label: "读取 csv.ts", detail: "src · 从第 3 行起", mono: false },
  );
  assert.equal(toolAction("mcp__docs__find", {}, "zh-CN"), "调用 docs 的 find");
  const code = step("codemode", { runsCode: true, children: [step("read")] });
  assert.equal(stepHeading(code).label, "Ran code · 1 tool call");
  assert.equal(
    stepHeading({ ...code, status: "running", children: [] }, "zh-CN").label,
    "正在运行代码 · 0 次工具调用",
  );
  const failed = step("bash", { status: "failed", details: { exitCode: 2 } });
  assert.equal(stepStatus(failed), "Exit code 2");
  assert.equal(stepStatus(failed, "zh-CN"), "退出码 2");
  assert.equal(stepStatus(step("read", { status: "failed" }), "zh-CN"), "失败");
  assert.equal(stepStatus(step("read", { status: "unpaired" }), "zh-CN"), "无结果");
  assert.equal(stepStatus(step("bash", { details: { exitCode: 0 } })), undefined);
});

test("the transcript renders live actions, finished steps and grouped work in Chinese", () => {
  const closed = {
    key: "1",
    name: "worker",
    args: { action: "close", workerId: "w-1" },
    output: "",
    status: "done",
  } as const;
  assert.equal(
    toolAction("worker", { args: { action: "close" }, status: "running" }, "zh-CN"),
    "正在关闭 Worker",
  );
  assert.equal(stepHeading(closed, "zh-CN").label, "请求关闭 Worker");
  assert.equal(
    summarizeWork(
      [
        closed,
        { ...closed, key: "2", args: { ...closed.args, workerId: "w-2" } },
        { ...closed, key: "3", name: "ticket", args: { action: "close", ticketId: "t-1" } },
        { ...closed, key: "4", name: "message_router", args: { message: "Are we done?" } },
      ],
      3,
      "zh-CN",
    ),
    "请求关闭 Worker，关闭 1 张工单，给 Router 发消息",
  );
});
test("work summaries distinguish model operations and count distinct subjects", () => {
  const step = (key: string, name: string, args: Record<string, unknown>): ToolStep => ({
    key,
    name,
    args,
    output: "",
    status: "done",
  });
  assert.equal(
    summarizeWork([
      step("a", "ticket", { action: "open" }),
      step("b", "ticket", { action: "edit", ticketId: "t-1" }),
      step("c", "ticket", { action: "open", ticketId: "t-1" }),
    ]),
    "Created 1 ticket, updated 1 ticket, reopened 1 ticket",
  );
  assert.equal(
    summarizeWork(
      [
        step("a", "ticket", { action: "close", ticketId: "t-1" }),
        step("b", "ticket", { action: "close", ticketId: "t-2" }),
        step("c", "ticket", { action: "edit", ticketId: "t-3" }),
        step("d", "read", { path: "eevee:t-4" }),
      ],
      4,
    ),
    "Closed 2 tickets, updated 1 ticket, checked tickets",
  );
  assert.equal(
    summarizeWork(
      [
        step("a", "worker", { action: "start", ticketId: "t-1", title: "One" }),
        step("b", "worker", { action: "start", ticketId: "t-1", title: "Two" }),
        step("c", "worker", { action: "send", workerId: "w-7", message: "Go" }),
        step("d", "worker", { action: "send", workerId: "w-7", message: "Again" }),
      ],
      4,
    ),
    "Started 2 Workers, messaged 1 Worker",
  );
  assert.equal(
    summarizeWork(
      [
        step("a", "worker", { action: "close", workerId: "w-1" }),
        step("b", "worker", { action: "close", workerId: "w-3" }),
        step("c", "worker", { action: "close", workerId: "w-1" }),
        step("d", "worker", { action: "send", workerId: "w-2", message: "Ping" }),
      ],
      4,
    ),
    "Requested Worker closure, messaged 1 Worker",
  );
  assert.equal(
    summarizeWork(
      [
        step("a", "history", { action: "search", query: "review" }),
        step("b", "tasks", { action: "list" }),
        step("c", "message_router", { message: "Proceed?" }),
        step("d", "ask_user", { kind: "question", questions: [{ question: "Review this" }] }),
      ],
      4,
    ),
    "Checked history, checked tasks, messaged Router, asked you",
  );
});

test("settled truncation/stopped/empty completions and tool duration", () => {
  const items = reduce([
    e(1, [a(reply.content, { stopReason: "length" })]),
    e(2, [a("Partial", { stopReason: "aborted" })]),
    e(3, [a("", { stopReason: "aborted" })]),
    e(4, [a("  ", { stopReason: "stop" })]),
    e(5, [a("", { stopReason: "stop", errorMessage: "failure" })]),
    e(6, [a([c("x", "read")], { stopReason: "toolUse" })]),
  ]);
  assert.deepEqual(
    items.flatMap((i) => (i.kind === "assistant" ? [i.completion] : [])),
    ["length", "aborted", "aborted", "empty"],
  );
});

test("every part of a reply knows that the reply was not finished", () => {
  const ends = (stopReason: string, content: Parameters<typeof a>[0] = "Partial") =>
    reduce([e(1, [u0]), e(2, [a(content, { stopReason })])]).flatMap((item) =>
      item.kind === "assistant" && item.text ? [item.end] : [],
    );
  assert.deepEqual(ends("stop"), [undefined]);
  assert.deepEqual(ends("aborted"), ["stopped"]);
  assert.deepEqual(ends("length"), ["cut-off"]);
  assert.deepEqual(ends("error"), ["cut-off"]);
  const beforeTool = [{ type: "text", text: "Partial" }, c("x", "read")];
  assert.deepEqual(ends("aborted", beforeTool), ["stopped"]);
  assert.deepEqual(ends("toolUse", beforeTool), [undefined]);
});

test("a reply stopped while it calls a tool stays one row, and ends its turn", () => {
  const rows = (stopReason: string, content: unknown[]) =>
    reduce([e(1, [u0]), e(2, [a(content, { stopReason })])]);
  const text = { type: "text", text: "Partial" };
  const seen = (items: readonly TranscriptItem[]) =>
    items.flatMap((item) =>
      item.kind === "assistant" ? [[item.key, item.text, item.completion, item.interim]] : [],
    );
  for (const stopReason of ["aborted", "length"]) {
    const items = rows(stopReason, [text, c("x", "read")]);
    assert.deepEqual(seen(items), [["2:0", "Partial", stopReason, undefined]]);
    assert.equal(new Set(items.map(({ key }) => key)).size, items.length);
    assert.ok(items.some((item) => item.kind === "worked"));
    assert.equal(turnAfter(items).ended, true);
    assert.deepEqual(seen(rows(stopReason, [c("x", "read")])), [
      ["2:0", "", stopReason, undefined],
    ]);
  }
  const calling = rows("toolUse", [text, c("x", "read")]);
  assert.deepEqual(seen(calling), [["2:0", "Partial", undefined, true]]);
  assert.equal(turnAfter(calling).ended, false);
});

test("a notice after a stop starts background work, but one during a retry does not", () => {
  const work = (id: number, call: string) => e(id, [a([c(call, "read")]), r(call, "ok")]);
  const notice = (id: number) => e(id, [u("Done.")], "eevee.notice");
  const shown = (entries: Parameters<typeof reduce>[0]) =>
    silenceBackgroundCoordination(reduce(entries)).flatMap((item) =>
      stepsOf(item).map(({ key }) => key),
    );
  const partial = [{ type: "text", text: "Partial" }, c("own", "read")];
  for (const stopReason of ["aborted", "length"])
    for (const content of [partial, partial.slice(1)]) {
      const stopped = [e(1, [u0]), e(2, [a(content, { stopReason }), r("own", "ok")])];
      assert.deepEqual(shown([...stopped, notice(3), work(4, "background")]), ["own"]);
    }
  const failed = [e(1, [u0]), e(2, [a("", { stopReason: "error", errorMessage: "503" })])];
  assert.deepEqual(shown([...failed, work(3, "retried"), notice(4), work(5, "more")]), [
    "retried",
    "more",
  ]);
});

test("collaboration messages retain their sender, not model-only headers", () => {
  const items = reduce([
    { ...e(1, [u("[Router]\nKeep it.")], "eevee.router-message"), data: { text: "Keep it." } },
    {
      ...e(2, [u("Worker 7 on Ticket t-12345678 (run 2):\n\nWhich version?")], "eevee.notice"),
      data: {
        type: "ticket_message",
        body: "Which version?",
        ticketId: "t-12345678",
        workerId: "w-7",
      },
    },
    e(3, [u("[Router]\nUser text")], "pi.user"),
  ]);
  assert.deepEqual(
    items.flatMap((i) =>
      i.kind === "notice" || i.kind === "user" ? [[i.kind, i.from, i.text]] : [],
    ),
    [
      ["notice", "router", "Keep it."],
      ["notice", "w-7", "Which version?"],
      ["user", undefined, "[Router]\nUser text"],
    ],
  );
});

test("recovery prompts never appear as messages from the user", () => {
  const items = reduce([
    e(1, [u("Question")], "pi.user"),
    e(2, [a("short", { stopReason: "length" })]),
    e(3, [u("internal request")], "eevee.reply-recovery"),
    e(4, [a("Answer")]),
  ]);
  assert.deepEqual(
    items.flatMap((item) => (item.kind === "user" ? [item.text] : [])),
    ["Question"],
  );
  assert.ok(items.some((item) => item.kind === "assistant" && item.text === "Answer"));
});

test("user images: only complete blob URLs or inline data survive", () => {
  const blobUrl = `/api/projects/${projectA}/blobs/${"a".repeat(64)}`;
  const img = (x: Record<string, unknown>) => ({ type: "image", mimeType: "image/png", ...x });
  const [message] = reduce([
    e(1, [
      u([
        img({ blobUrl: "/api/projects/example/blobs/abc..." }),
        img({ blobUrl }),
        img({ data: "aGVsbG8=" }),
        img({ blobUrl: "https://example.com/x.png" }),
        img({ blobUrl: blobUrl.replace("/blobs/", "/files/") }),
        img({ blobUrl: blobUrl.replace(projectA, "demo") }),
      ]),
    ]),
  ]);
  assert.ok(message?.kind === "user");
  assert.deepEqual(message.images, [
    { mimeType: "image/png", blobUrl },
    { mimeType: "image/png", data: "aGVsbG8=" },
  ]);
});

test("images a tool returns stay with its step", () => {
  const blobUrl = `/api/projects/${projectA}/blobs/${"b".repeat(64)}`;
  const items = reduce([
    e(1, [u0, a([c("shot", "read", { path: "shot.png" }), c("text", "read")])]),
    e(2, [
      r("shot", [
        { type: "text", text: "Read image file" },
        { type: "image", mimeType: "image/png", blobUrl },
      ]),
      r("text", "plain"),
    ]),
  ]);
  const group = items.find((item) => item.kind === "worked");
  assert.ok(group?.kind === "worked");
  assert.deepEqual(
    stepsOf(group).map(({ output, images }) => [output, images]),
    [
      ["Read image file", [{ mimeType: "image/png", blobUrl }]],
      ["plain", undefined],
    ],
  );
  const [orphan] = reduce([e(3, [r("gone", [{ type: "image", mimeType: "image/png", blobUrl }])])]);
  assert.ok(orphan?.kind === "worked");
  assert.deepEqual(stepsOf(orphan)[0]?.images, [{ mimeType: "image/png", blobUrl }]);
});

test("codemode children group under their parent (live and settled)", () => {
  const child = { callId: "code/call-1", name: "grep", arguments: { pattern: "needle" } };
  const parent = e(1, [a([c("code", "codemode", { code: "…" })])]);
  const running = reduce(
    [parent],
    live({
      activeTools: [{ callId: "code", name: "codemode", status: "running" }],
      nestedTools: [
        {
          ...child,
          parentCallId: "code",
          parentTaskId: 1,
          taskId: 2,
          status: "running",
          output: "partial",
        },
        {
          ...child,
          callId: "other/call-1",
          parentCallId: "other",
          parentTaskId: 3,
          taskId: 4,
          status: "running",
        },
      ],
    }),
  );
  assert.equal(running[0]?.kind, "worked");
  assert.equal(stepsOf(running[0]).length, 1);
  assert.equal(stepsOf(running[0])[0]?.children?.length, 1);
  assert.equal(stepsOf(running[0])[0]?.children?.[0]?.output, "partial");
  const settledWith = (details: unknown) =>
    reduce([parent, e(2, [r("code", "", { toolName: "codemode", details })])]);
  const calls = {
    calls: [
      {
        id: 1,
        name: "grep",
        args: '{"pattern":"needle"}',
        subject: { pattern: "needle" },
        status: "error",
        error: "failed",
      },
    ],
  };
  const settled = settledWith(calls);
  assert.equal(stepsOf(settled[0])[0]?.children?.[0]?.status, "failed");
  assert.deepEqual(findMatches(settled, "needle"), [
    { key: "code/c1", groupKey: settled[0]?.key, occurrence: 0 },
  ]);
});

test("settled Code Mode steps link to files even when the argument preview is truncated", () => {
  const calls = [
    {
      id: 1,
      name: "write",
      status: "ok",
      args: '{"content":"long...',
      subject: { path: "/work/a.txt" },
    },
    {
      id: 2,
      name: "read",
      status: "ok",
      args: '{"path":"b.txt","offset":5}',
      subject: { path: "b.txt", offset: 5 },
    },
  ];
  const [row] = reduce([
    e(1, [a([c("code", "codemode", { code: "…" })])]),
    e(2, [r("code", "", { toolName: "codemode", details: { calls } })]),
  ]);
  assert.deepEqual(
    stepsOf(row)[0]?.children?.map((step) => stepTarget(step, roots("/work"))),
    [
      { kind: "file", path: "a.txt", workspace: "ws-1" },
      { kind: "file", path: "b.txt", start: 5 },
    ],
  );
});

test("thinking streams standalone, settles as disclosure, and nests live", () => {
  assert.deepEqual(reduce([], live({ partialThinking: "Consider both options" })), [
    {
      kind: "assistant",
      key: "streaming",
      text: "",
      streaming: true,
      thinking: "Consider both options",
      thinkingActive: true,
    },
  ]);
  assert.equal(
    reduce([], live({ partialThinking: "Consider both options", partialText: "Answer" }))[0]?.kind,
    "assistant",
  );
  const [settled] = reduce([
    e(1, [
      a(
        [
          { type: "thinking", thinking: "Consider both options" },
          { type: "text", text: "Answer" },
        ],
        {
          durationMs: 1000,
          usage: { output: 30 },
        },
      ),
    ]),
  ]);
  assert.ok(
    settled?.kind === "assistant" &&
      settled.thinking === "Consider both options" &&
      settled.speed === 30,
  );
  const streaming = reduce(
    [e(1, [u0, a([c("a", "read")])])],
    live({
      partialThinking: "Deciding next step",
      activeTools: [{ callId: "a", name: "read", status: "running", output: "" }],
    }),
  );
  assert.equal(streaming.find((i) => i.kind === "worked")?.liveThinking, "Deciding next step");
  assert.equal(
    streaming.some((i) => i.key === "streaming"),
    false,
  );
});

test("mid-turn assistant text stays in flow between work groups", () => {
  const think = (thinking: string) => ({ type: "thinking", thinking });
  const items = reduce([
    e(1, [u0, a([think("Check the files"), c("a", "read")], { timestamp: 1100 })]),
    e(2, [
      r("a", "a", { timestamp: 1500 }),
      a([think("Now edit"), { type: "text", text: "I will edit it." }, c("b", "edit")], {
        timestamp: 1600,
      }),
    ]),
    e(3, [
      r("b", "ok", { timestamp: 2000 }),
      a([think("Summarize"), { type: "text", text: "Done." }], { timestamp: 2100 }),
    ]),
  ]);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["user", "worked", "assistant", "worked", "assistant"],
  );
  const [, first, interim, second, final] = items;
  assert.ok(first?.kind === "worked" && second?.kind === "worked");
  assert.deepEqual(
    first.steps.map((s) => (isThoughtStep(s) ? "thought" : "tool")),
    ["thought", "tool"],
  );
  const [firstStep] = first.steps;
  assert.ok(firstStep && isThoughtStep(firstStep) && firstStep.thinking === "Check the files");
  assert.equal(first.durationMs, 500);
  assert.equal(first.autoOpen, false);
  assert.deepEqual(interim, {
    kind: "assistant",
    key: "2:1",
    text: "I will edit it.",
    thinking: "Now edit",
    interim: true,
    at: 1600,
  });
  assert.equal(second.startedAt, 1600);
  assert.equal(second.durationMs, 400);
  assert.ok(final?.kind === "assistant" && final.thinking === "Summarize" && !final.interim);
});

test("out-of-order results pair by ID; missing calls kept; orphan results shown", () => {
  const items = reduce([
    e(1, [u0, a([c("a", "read"), c("b", "bash"), c("c", "list")])]),
    e(2, [
      r("b", "\u001b[32mready\u001b[0m\r\n", { details: { exitCode: 0 }, timestamp: 4500 }),
      r("a", "read result", { timestamp: 3000 }),
      { role: "toolResult", toolCallId: "orphan", toolName: "write", content: "orphan result" },
    ]),
    e(3, [reply]),
  ]);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["user", "worked", "assistant"],
  );
  const group = items.find((i) => i.kind === "worked");
  assert.ok(group?.kind === "worked");
  assert.equal(group.durationMs, 3500);
  assert.deepEqual(
    stepsOf(group).map(({ key, output, status }) => [key, output, status]),
    [
      ["a", "read result", "done"],
      ["b", "ready", "done"],
      ["c", "", "unpaired"],
      ["orphan", "orphan result", "done"],
    ],
  );
  assert.deepEqual(stepsOf(group)[1]?.details, { exitCode: 0 });
  assert.equal(chatWorkOpen(group, false, false).tools, false);
});

test("live calls merge with durable calls and keep the disclosure key after settling", () => {
  const draft = reduce(
    [e(1, [u0])],
    live({
      partialText: "Working on it",
      partialToolCalls: [{ id: "a", name: "read", arguments: { path: "README.md" } }],
      activeTools: [{ callId: "a", name: "read", status: "running", output: "partial" }],
    }),
  );
  const liveGroup = draft.find((i) => i.kind === "worked");
  assert.ok(liveGroup?.kind === "worked");
  assert.equal(stepsOf(liveGroup)[0]?.status, "running");
  assert.deepEqual(stepsOf(liveGroup)[0]?.args, { path: "README.md" });
  assert.equal(liveGroup.live, true);
  assert.equal(chatWorkOpen(liveGroup, false, false).tools, false);
  assert.equal(chatWorkOpen(liveGroup, true, false).tools, true);
  const durable = e(2, [a([c("a", "read")])]);
  const settled = reduce([e(1, [u0]), durable, e(3, [reply])]).find((i) => i.kind === "worked");
  assert.ok(settled?.kind === "worked");
  assert.equal(settled.key, liveGroup.key);
  assert.equal(chatWorkOpen(settled, false, false).tools, false);
  assert.equal(chatWorkOpen(settled, true, false).tools, true);
  assert.equal(chatWorkOpen(settled, false, false, "a").tools, true);
});

test("findMatches covers prose, names/arguments, diffs, and clean output", () => {
  const items = reduce([
    e(1, [u0, a([c("a", "read", { path: "release.md" }), c("b", "edit", { path: "notes.md" })])]),
    e(2, [
      r("a", "release checklist"),
      r("b", "updated", { details: { diff: "+ship it" } }),
      reply,
    ]),
  ]);
  assert.deepEqual(
    findMatches(items, " RELEASE ").map(({ key, occurrence }) => [key, occurrence]),
    [
      ["1:0", 0],
      ["a", 0],
      ["a", 1],
      ["2:2", 0],
      ["2:2", 1],
    ],
  );
  assert.deepEqual(findMatches(items, "ship it"), [
    { key: "b", groupKey: "worked:a", occurrence: 0 },
  ]);
  assert.deepEqual(findMatches(items, "  "), []);
  assert.deepEqual(diffStats("@@\n-old\n+new"), { added: 1, removed: 1 });
  assert.deepEqual(findMatches(items, "absent"), []);
});

test("timestamps format, same-sender turns group, quoted replies locate their target", () => {
  const t0 = new Date(2026, 11, 7, 9, 5).getTime();
  const items = reduce([
    e(1, [u("First message", { timestamp: t0 })]),
    e(2, [u("Follow-up right after", { timestamp: t0 + 60_000 })]),
    e(3, [u("Much later message", { timestamp: t0 + 600_000 })]),
    e(4, [a("Here is the rollout plan for the weekend deploy.", { timestamp: t0 + 605_000 })]),
    e(5, [
      u("> rollout plan for the weekend deploy\n\nLooks good, ship it.", {
        timestamp: t0 + 620_000,
      }),
    ]),
  ]);
  assert.equal(formatMessageTime(t0), "09:05");
  assert.equal(formatMessageTime(undefined), "");
  const [first, second, third, fourth, fifth] = items;
  assert.ok(fourth && fifth);
  assert.equal(isGroupedMessage(first, second), true);
  assert.equal(isGroupedMessage(second, third), false);
  assert.equal(isGroupedMessage(third, fourth), false);
  const targets = quotedTargets(items, (text) => /^> (.+)\n\n/.exec(text)?.[1]);
  assert.deepEqual(targets.get(fifth.key), { key: fourth.key });
});

test("replaying the open group keeps earlier calls distinct and each live frame independent", () => {
  const settled = settledOf([
    e(1, [a([c("done", "read")]), r("done", "ok"), reply]),
    e(2, [a([c("open", "write"), c("next", "read")]), r("open", "ok")]),
  ]);
  const frame = (output: string) =>
    splitLiveTranscript(
      settled,
      live({
        activeTools: [
          { callId: "done", name: "read", status: "done" },
          { callId: "next", name: "read", status: "running", output },
          { callId: "live", name: "edit", status: "running", output },
        ],
      }),
    );
  for (const output of ["first", "second"]) {
    const { prefix, tail } = frame(output);
    assert.equal(prefix[0], settled.finalItems[0]);
    assert.deepEqual(
      tail.flatMap(stepsOf).map(({ key, output }) => [key, output]),
      [
        ["open", "ok"],
        ["next", output],
        ["live", output],
      ],
    );
  }
});

test("thinking and prose reuse completed steps without changing the settled group", () => {
  const day = new Date(2026, 11, 7, 15).getTime();
  const note = { type: "thinking", thinking: "Inspect the file" };
  const settled = settledOf([
    e(1, [u("First", { timestamp: day - 86_400_000 })], "pi.user"),
    e(2, [u("Next", { timestamp: day })], "pi.user"),
    e(3, [a([note, c("check", "read")]), r("check", "ok", { timestamp: day + 300 })]),
  ]);
  const group = settled.finalItems.at(-1);
  assert.ok(group?.kind === "worked");
  const initial = structuredClone(group);
  const thinking = splitLiveTranscript(settled, live({ partialThinking: "Next" }));
  assert.deepEqual(
    thinking.prefix.map((item) => item.kind),
    ["user", "date", "user"],
  );
  const [working] = thinking.tail;
  assert.ok(working?.kind === "worked");
  assert.equal(working.steps, group.steps);
  assert.deepEqual(working.steps[0], { key: "thought:3:0", thinking: note.thinking });
  assert.equal(working.liveThinking, "Next");
  assert.equal(working.live, true);
  const [finished, text] = splitLiveTranscript(
    settled,
    live({ partialThinking: "Next", partialText: "Answer" }),
  ).tail;
  assert.ok(finished?.kind === "worked");
  assert.equal(finished.steps, group.steps);
  assert.equal(finished.durationMs, 300);
  assert.equal(finished.live, false);
  assert.equal(finished.autoOpen, false);
  assert.equal(finished.liveThinking, undefined);
  assert.ok(text?.kind === "assistant" && text.text === "Answer" && text.thinking === "Next");
  assert.equal(working.live, true);
  assert.deepEqual(group, initial);
});

test("a later result or live tool still updates an untimed group after a text-only frame", () => {
  const call = e(1, [a([c("check", "codemode")])]);
  const settled = settledOf([call]);
  const [thinking] = splitLiveTranscript(settled, live({ partialThinking: "Plan" })).tail;
  assert.equal(stepsOf(thinking)[0]?.status, "unpaired");
  const [active] = splitLiveTranscript(
    settled,
    live({
      activeTools: [{ callId: "check", name: "codemode", status: "running", output: "now" }],
    }),
  ).tail;
  assert.equal(stepsOf(active)[0]?.output, "now");
  const [nested] = splitLiveTranscript(
    settled,
    live({
      nestedTools: [
        {
          parentCallId: "check",
          callId: "child",
          name: "read",
          status: "running",
          output: "child",
        },
      ],
    }),
  ).tail;
  assert.equal(stepsOf(nested)[0]?.children?.[0]?.output, "child");
  const [preparing] = splitLiveTranscript(
    settled,
    live({ partialToolCalls: [{ id: "next", name: "read" }] }),
  ).tail;
  assert.equal(stepsOf(preparing)[1]?.status, "preparing");
  assert.equal(stepsOf(thinking).length, 1);
  const paired = settledOf([call, e(2, [r("check", "failed", { isError: true })])]);
  const [failed] = splitLiveTranscript(paired, live({ partialText: "Try again" })).tail;
  assert.ok(failed?.kind === "worked" && failed.autoOpen);
  assert.equal(failed.durationMs, undefined);
  assert.equal(stepsOf(failed)[0]?.status, "failed");
  assert.equal(stepsOf(thinking)[0]?.status, "unpaired");
});

test("streaming after interim text in the tool call retains both tail rows", () => {
  const settled = settledOf([e(1, [a([{ type: "text", text: "Looking" }, c("a", "read")])])]);
  const { tail } = splitLiveTranscript(settled, live({ partialText: "Found it" }));
  assert.deepEqual(
    tail.map((item) => item.key),
    ["1:0", "worked:a", "streaming"],
  );
});

test("live frames preserve settled prefix identities and share the prefix array", () => {
  const entries = [e(1, [u0]), e(2, [reply]), e(3, [u("Next question", { timestamp: 6000 })])];
  const settled = settledOf(entries);
  const f1 = splitLiveTranscript(settled, live({ partialText: "Drafting" }));
  const f2 = splitLiveTranscript(settled, live({ partialText: "Drafting reply…" }));
  assert.equal(f1.prefix, f2.prefix);
  assert.equal(f1.prefix.length, 3);
  for (const [i, item] of f1.prefix.entries()) assert.equal(item, settled.finalItems[i]);
  const latest = f2.tail.at(-1);
  assert.ok(latest?.kind === "assistant");
  assert.equal(latest.text, "Drafting reply…");
});

test("an assignment shows its Ticket reference and only the instruction the Router wrote", () => {
  const brief =
    '<ticket id="t-1" title="Design">\n<ticket>\nsample\n</ticket>\nInternal\n</ticket>';
  const [item] = reduce([
    {
      ...e(1, [u(`[Router]\n${brief}\n\n[Assignment]\nCheck buttons.`)], "eevee.router-message"),
      data: { text: "Check buttons.", assignment: { ticketId: "t-1", title: "Design" } },
    },
  ]);
  assert.ok(item?.kind === "notice");
  assert.equal(item.from, "router");
  assert.equal(item.text, "Check buttons.");
  assert.deepEqual(item.references, [{ kind: "ticket", label: "Design", detail: "t-1" }]);
});

test("find matches the words on screen, across formatting and not the Markdown behind them", () => {
  const rows = reduce([
    e(1, [u0], "pi.user"),
    e(
      2,
      [
        a(
          "但**没有**在释放时清理。\n\n| 列 | 值 |\n| --- | --- |\n| 上限 | 60 秒 |\n\n- `retry`\n  again",
        ),
      ],
      "pi.assistant",
    ),
  ]);
  assert.equal(findMatches(rows, "没有在释放时").length, 1);
  assert.equal(findMatches(rows, "**").length, 0);
  assert.equal(findMatches(rows, "---").length, 0);
  assert.equal(findMatches(rows, "retry again").length, 1);
  assert.equal(findMatches(rows, "上限 60").length, 0);
  assert.equal(visibleText("# A\n\n[b](https://example.com) c"), `A${BREAK}${BREAK}b c`);
});

test("a command's result is its last line, and file arguments alone do not establish line changes", () => {
  assert.equal(lastLine("building…\nerror: port 80 is taken\n\n"), "error: port 80 is taken");
  assert.equal(cleanOutput("\u001b[32mok\u001b[0m\r\n<harness>"), "ok\n<harness>");
  const step = (name: string, args: Record<string, unknown>): ToolStep => ({
    key: name,
    name,
    args,
    status: "done",
    output: "",
  });
  assert.deepEqual(stepChanges(step("write", { path: "a", content: "1\n2\n" })), {
    added: 0,
    removed: 0,
  });
  assert.deepEqual(stepChanges(step("edit", { path: "a", oldText: "x", newText: "y\nz" })), {
    added: 0,
    removed: 0,
  });
  assert.deepEqual(stepChanges(step("bash", { command: "ls" })), { added: 0, removed: 0 });
});

test("append-only history keeps every user and assistant message without folding", () => {
  const rows = reduce([
    e(1, [u("First question")], "pi.user"),
    e(2, [a("First answer")], "pi.assistant"),
    e(3, [u("Second question")], "pi.user"),
    e(4, [a("Second answer")], "pi.assistant"),
  ]);
  assert.deepEqual(
    rows.map((item) => [item.kind, item.key]),
    [
      ["user", "1:0"],
      ["assistant", "2:0"],
      ["user", "3:0"],
      ["assistant", "4:0"],
    ],
  );
  assert.equal(focusRowKey(rows, "1:0"), "1:0");
  assert.equal(findMatches(rows, "answer").length, 2);
  assert.equal(firstReadableKey(rows, true), "1:0");
});

test("a GenUI check is a small row of its own that doesn't take over the reply before it", () => {
  const note =
    "[GenUI check] Problems in genui blocks of your earlier replies:\n- eevee:m-1 block 1";
  const check = { ...e(2, [u(note)], "eevee.genui-check"), data: { blocks: 2 } };
  const entries = [e(1, [u0, reply]), check];
  const settled = settledOf(entries);
  const row = settled.finalItems.at(-1);
  assert.deepEqual(row, { kind: "genui-check", key: "2:0", text: note, blocks: 2 });
  assert.equal(continueKey(settled, undefined), undefined);
  assert.equal(firstReadableKey([row], false), undefined);
  assert.deepEqual(findMatches(settled.finalItems, "GenUI check"), []);
});

test("reading the GenUI guide is named for what it is, not shown as a file", () => {
  const [guide] = stepsOf(
    reduce([
      e(1, [
        a([c("g", "read", { path: "eevee:guide/genui/charts", limit: 5 })]),
        r("g", "# Charts"),
      ]),
    ])[0],
  );
  assert.ok(guide);
  assert.deepEqual(stepHeading(guide, "zh-CN"), {
    label: "查阅 GenUI 指南",
    detail: "",
    mono: false,
  });
  assert.equal(summarizeWork([guide, guide], 3, "zh-CN"), "查阅 GenUI 指南");
});
