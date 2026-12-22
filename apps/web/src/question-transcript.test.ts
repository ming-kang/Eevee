import assert from "node:assert/strict";
import test from "node:test";
import {
  type EntryRecordPayload,
  QuestionId,
  type RouterQuestion,
  TicketId,
} from "@eevee/protocol";
import {
  missingQuestion,
  questionReminders,
  questionRows,
  questionsNeedingDetails,
  referencedQuestionIds,
  ticketsWaitingForUser,
} from "./question-transcript.ts";
import {
  reduceSettledTranscript,
  reduceTranscript,
  silenceBackgroundCoordination,
  splitLiveTranscript,
  startTurn,
} from "./transcript.ts";
import { buildQuotedTargets, findMatches, focusRowKey } from "./transcript-targets.ts";

const question: RouterQuestion = {
  id: QuestionId.from(1),
  status: "pending",
  createdAt: 100,
  updatedAt: 100,
  items: [{ question: "Keep docs?", options: [{ label: "Yes" }, { label: "No" }] }],
};
const answered: RouterQuestion = {
  ...question,
  status: "answered",
  items: [{ question: "Keep docs?" }],
  answers: ["No"],
  updatedAt: 200,
};
const withdrawn: RouterQuestion = { ...question, status: "withdrawn", updatedAt: 300 };
const index = (...items: RouterQuestion[]) => new Map(items.map((item) => [item.id, item]));
const call = (id: string, name = "ask_user") => ({ type: "toolCall", id, name, arguments: {} });
const result = (id: string, item = question) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "ask_user",
  content: "Delivered",
  details: { kind: "ask_user", item },
});
test("reminders count off-screen groups, including pending questions not loaded yet", () => {
  const other = { ...question, id: QuestionId.from(3) };
  const closed = { ...answered, id: QuestionId.from(2) };
  const visible = new Set([question.id, closed.id]);
  assert.deepEqual(questionReminders([question, other, closed], visible, 3), {
    pending: [other],
    count: 2,
  });
  assert.deepEqual(questionReminders([question, closed], visible), { pending: [], count: 0 });
  assert.deepEqual(questionReminders([question, closed], new Set()), {
    pending: [question],
    count: 1,
  });
});

const ask: EntryRecordPayload = {
  id: 1,
  conversationId: 1,
  kind: "pi.assistant",
  model: [
    { role: "assistant", content: [{ type: "text", text: "About the docs:" }, call("q")] },
    result("q"),
  ],
};
const answeredNotice: EntryRecordPayload = {
  id: 2,
  conversationId: 1,
  kind: "eevee.notice",
  model: [{ role: "user", content: "The user answered your question" }],
  data: {
    type: "question_answered",
    questionId: question.id,
    questions: ["Keep docs?"],
    answers: ["No"],
  },
};

test("a successful ask stays with its message, using current question state rather than the saved tool result", () => {
  const raw = reduceTranscript([ask]);
  const pending = questionRows(raw, index(question));
  assert.deepEqual(
    pending.rows.map((row) => row.kind),
    ["assistant", "question"],
  );
  const resolved = questionRows(reduceTranscript([ask, answeredNotice]), index(answered));
  assert.equal(resolved.rows.length, 2);
  const row = resolved.rows[1];
  assert.ok(row?.kind === "question");
  assert.equal(row.item, answered);
  assert.equal(row.key, pending.rows[1]?.key);
  assert.equal(focusRowKey(resolved.rows, "tool:1:0:q"), row.key);
  assert.equal(findMatches(resolved.rows, "Keep docs?").length, 1);
  assert.equal(raw[1]?.kind, "worked");
});

test("the answered notice anchors one row and never duplicates it; answered and withdrawn history show once", () => {
  const records = index(answered);
  const { seen } = questionRows(reduceTranscript([ask]), records);
  const tail = reduceTranscript([answeredNotice]);
  assert.equal(questionRows(tail, records, seen).rows.length, 0);
  assert.equal(questionRows(tail, records).rows[0]?.kind, "question");
  assert.equal(questionRows(tail, index()).rows.length, 0);

  const gone = questionRows(reduceTranscript([ask, answeredNotice]), index(withdrawn));
  assert.deepEqual(
    gone.rows.map((row) => row.kind),
    ["assistant", "question"],
  );
  const shown = gone.rows[1];
  assert.ok(shown?.kind === "question");
  assert.equal(shown.item.status, "withdrawn");
});

test("mixed work keeps failures, malformed calls and unrelated steps; identical questions use distinct IDs", () => {
  const second = { ...question, id: QuestionId.from(2) };
  const raw = reduceTranscript([
    {
      ...ask,
      model: [
        {
          role: "assistant",
          content: [call("r", "read"), call("q"), call("bad"), call("second"), call("legacy")],
        },
        { role: "toolResult", toolCallId: "r", content: "Read" },
        result("q"),
        { ...result("bad"), isError: true },
        result("second", second),
        { ...result("legacy"), details: {} },
      ],
    },
  ]);
  const { rows, seen } = questionRows(raw, index(question, second));
  assert.deepEqual(
    rows.flatMap((row) => (row.kind === "worked" ? row.steps.map((step) => step.key) : [])),
    ["r", "bad", "legacy"],
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["worked", "question", "worked", "question", "worked"],
  );
  assert.equal(new Set(rows.map(({ key }) => key)).size, rows.length);
  assert.deepEqual([...seen], [question.id, second.id]);
  assert.deepEqual(
    rows.flatMap((row) => (row.kind === "question" ? row.item.id : [])),
    [question.id, second.id],
  );
  assert.equal(questionRows(raw, index()).rows, raw);
});

test("an explicit jump can recover a question outside loaded history, never a second copy", () => {
  const records = index(question);
  assert.equal(missingQuestion(records, new Set(), undefined), undefined);
  assert.equal(missingQuestion(records, new Set(), QuestionId.from(2)), undefined);
  assert.equal(missingQuestion(records, new Set(), question.id)?.item, question);
  const { seen } = questionRows(reduceTranscript([ask]), records);
  assert.equal(missingQuestion(records, seen, question.id), undefined);
});

test("recovery, the live tail and settled history use one question key", () => {
  const records = index(question);
  const settled = reduceSettledTranscript([ask]);
  const live = splitLiveTranscript(settled, {
    busy: true,
    partialText: "",
    activeTools: [],
    partialToolCalls: [],
  });
  const fallback = missingQuestion(records, new Set(), question.id);
  assert.ok(fallback);
  const prefix = questionRows(live.prefix, records);
  const tail = questionRows(live.tail, records, prefix.seen);
  assert.equal(prefix.seen.has(question.id), false);
  assert.equal(missingQuestion(records, tail.seen, question.id), undefined);
  const finished = questionRows(splitLiveTranscript(settled).prefix, records);
  for (const { rows } of [tail, finished]) {
    assert.deepEqual(
      rows.filter((row) => row.kind === "question").map((row) => row.key),
      [fallback.key],
    );
  }
});

test("a final ask leaves ongoing thinking visible after the question", () => {
  const live = {
    busy: true,
    partialText: "",
    partialThinking: "Keep going",
    partialToolCalls: [],
    activeTools: [],
  };
  const { rows } = questionRows(reduceTranscript([ask], live), index(question));
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["assistant", "question", "assistant"],
  );
  assert.deepEqual(rows.at(-1), reduceTranscript([], live).at(-1));
  const following = { ...live, partialToolCalls: [call("next", "read")] };
  const { rows: continued } = questionRows(reduceTranscript([ask], following), index(question));
  assert.deepEqual(
    continued.map((row) => row.kind),
    ["assistant", "question", "worked"],
  );
  const work = continued.at(-1);
  assert.ok(work?.kind === "worked");
  assert.equal(work.liveThinking, live.partialThinking);
});

test("search and quotes address the rendered question row, not the removed notice", () => {
  const items = [{ question: "Docs?" }, { question: "What about macOS? macOS paths?" }];
  const pending: RouterQuestion = { ...question, items };
  const { rows } = questionRows(reduceTranscript([ask]), index(pending));
  assert.deepEqual(
    findMatches(rows, "macOS").map(({ key, occurrence }) => [key, occurrence]),
    [
      ["question:q-1", 0],
      ["question:q-1", 1],
    ],
  );
  const resolved: RouterQuestion = {
    ...pending,
    status: "answered",
    answers: ["No", "Keep the appendix"],
  };
  const reply = {
    ...ask,
    id: 3,
    model: [{ role: "user", content: "> Keep the appendix\n\nWhich file?" }],
  };
  const result = questionRows(reduceTranscript([ask, answeredNotice, reply]), index(resolved));
  const quotes = buildQuotedTargets(result.rows, (text) => /^> (.+)/.exec(text)?.[1]);
  assert.equal(quotes.get("3:0")?.key, "question:q-1");
  assert.equal(findMatches(result.rows, "appendix")[0]?.key, "question:q-1");
});

test("paginated chat slices hide leading worked blocks whose turn origin is above the window", () => {
  const bgStep: EntryRecordPayload = {
    id: 50,
    conversationId: 1,
    kind: "pi.assistant",
    model: [
      { role: "assistant", content: [call("r", "report")] },
      { role: "toolResult", toolCallId: "r", toolName: "report", content: "Approved" },
      { role: "assistant", content: [call("e", "end_turn")] },
      { role: "toolResult", toolCallId: "e", toolName: "end_turn", content: "Ended" },
    ],
  };
  const userTurn: EntryRecordPayload = {
    id: 51,
    conversationId: 1,
    kind: "pi.user",
    model: [{ role: "user", content: "Status?" }],
  };
  const replyTurn: EntryRecordPayload = {
    id: 52,
    conversationId: 1,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: "All clear." }],
  };
  const raw = reduceTranscript([bgStep, userTurn, replyTurn]);
  const paginated = silenceBackgroundCoordination(raw, startTurn("unknown"));
  assert.deepEqual(
    paginated.map((item) => item.kind),
    ["user", "assistant"],
  );
  const fromStart = silenceBackgroundCoordination(raw);
  assert.deepEqual(
    fromStart.map((item) => item.kind),
    ["worked", "user", "assistant"],
  );
});

test("only pending questions leave their ticket waiting for the user", () => {
  const [open, closed] = [TicketId.from(4), TicketId.from(5)];
  assert.deepEqual(
    [
      ...ticketsWaitingForUser([
        question,
        { ...question, ticketId: open },
        { ...answered, ticketId: closed },
        { ...withdrawn, ticketId: closed },
      ]),
    ],
    [open],
  );
});

test("missingQuestion does not hoist an older question while earlier history can still load", () => {
  const records = index(question);
  assert.equal(missingQuestion(records, new Set(), question.id, true), undefined);
  assert.equal(missingQuestion(records, new Set(), question.id, false)?.item, question);
});

test("questionsNeedingDetails identifies missing transcript questions, partial questions, and focused IDs", () => {
  const second = { ...question, id: QuestionId.from(2) };
  const third = { ...question, id: QuestionId.from(3) };
  const rows = reduceTranscript([
    ask,
    {
      ...ask,
      id: 3,
      model: [
        { role: "assistant", content: [call("q2"), call("bad")] },
        result("q2", second),
        { ...result("bad", third), isError: true },
      ],
    },
    {
      ...answeredNotice,
      id: 4,
      data: {
        type: "question_answered",
        questionId: QuestionId.from(4),
        questions: ["Old?"],
        answers: ["Yes"],
      },
    },
  ]);

  assert.deepEqual(referencedQuestionIds(rows, QuestionId.from(5)), [
    QuestionId.from(5),
    QuestionId.from(1),
    QuestionId.from(2),
    QuestionId.from(4),
  ]);

  const partialPending: RouterQuestion = { ...question, partial: true };
  const partialAnswered: RouterQuestion = {
    ...second,
    status: "answered",
    partial: true,
    answers: undefined,
  };
  const fullNotice: RouterQuestion = {
    id: QuestionId.from(4),
    status: "answered",
    items: [{ question: "Old?" }],
    answers: ["Yes"],
    createdAt: 1,
    updatedAt: 2,
  };

  assert.deepEqual(
    questionsNeedingDetails(
      rows,
      index(partialPending, partialAnswered, fullNotice),
      QuestionId.from(5),
    ),
    [QuestionId.from(5), QuestionId.from(1), QuestionId.from(2)],
  );
  assert.deepEqual(
    questionsNeedingDetails(rows, index(question, second, fullNotice), QuestionId.from(1)),
    [],
  );

  const partialAnchored = questionRows(reduceTranscript([ask]), index(partialPending));
  const rendered = partialAnchored.rows[1];
  assert.ok(rendered?.kind === "question");
  assert.equal(rendered.item.partial, true);
  assert.equal(rendered.key, "question:q-1");
});
