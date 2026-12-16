import assert from "node:assert/strict";
import test from "node:test";
import type { EntryRecordPayload, InboxItem } from "@eevee/protocol";
import { inboxRows, missingDecision } from "./inbox-transcript.ts";
import { reduceSettledTranscript, reduceTranscript, splitLiveTranscript } from "./transcript.ts";
import { buildQuotedTargets, findMatches } from "./transcript-targets.ts";

const question: InboxItem = {
  id: "inb-1",
  kind: "question",
  status: "pending",
  createdAt: 100,
  updatedAt: 100,
  payload: {
    kind: "question",
    items: [{ question: "Keep docs?", options: [{ label: "Yes" }, { label: "No" }] }],
  },
};
const answered: InboxItem = {
  ...question,
  status: "answered",
  payload: {
    ...question.payload,
    kind: "question",
    items: [{ question: "Keep docs?" }],
    answers: ["No"],
  },
};
const index = (...items: InboxItem[]) => new Map(items.map((item) => [item.id, item]));
const call = (id: string, name = "ask_user") => ({ type: "toolCall", id, name, arguments: {} });
const result = (id: string, item = question) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "ask_user",
  content: "Delivered",
  details: { kind: "ask_user", item },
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
const notice: EntryRecordPayload = {
  id: 2,
  conversationId: 1,
  kind: "eevee.notice",
  model: [{ role: "user", content: "The user answered your question" }],
  data: {
    type: "inbox_answered",
    kind: "question",
    inboxId: question.id,
    questions: ["Keep docs?"],
    answers: ["No"],
  },
};

test("a successful ask stays with its message, using current Inbox state rather than the saved tool result", () => {
  const raw = reduceTranscript([ask]);
  const pending = inboxRows(raw, index(question));
  assert.deepEqual(
    pending.rows.map((row) => row.kind),
    ["assistant", "decision"],
  );
  const resolved = inboxRows(reduceTranscript([ask, notice]), index(answered));
  assert.equal(resolved.rows.length, 2);
  const row = resolved.rows[1];
  assert.ok(row?.kind === "decision");
  assert.equal(row.item, answered);
  assert.equal(row.key, pending.rows[1]?.key);
  assert.equal(findMatches(resolved.rows, "Keep docs?").length, 1);
  assert.equal(raw[1]?.kind, "worked");
});

test("a live notice does not duplicate its settled decision; an orphan notice still preserves the answer", () => {
  const records = index(answered);
  const { seen } = inboxRows(reduceTranscript([ask]), records);
  const tail = reduceTranscript([notice]);
  assert.equal(inboxRows(tail, records, seen).rows.length, 0);
  assert.equal(inboxRows(tail, records).rows[0]?.kind, "decision");
  assert.equal(inboxRows(tail, index()).rows[0]?.kind, "notice");
});

test("mixed work keeps failures, malformed calls and unrelated steps; identical questions use distinct IDs", () => {
  const second = { ...question, id: "inb-2" };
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
  const { rows, seen } = inboxRows(raw, index(question, second));
  assert.deepEqual(
    rows.flatMap((row) => (row.kind === "worked" ? row.steps.map((step) => step.key) : [])),
    ["r", "bad", "legacy"],
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["worked", "decision", "worked", "decision", "worked"],
  );
  assert.equal(new Set(rows.map(({ key }) => key)).size, rows.length);
  assert.deepEqual([...seen], [question.id, second.id]);
  assert.deepEqual(
    rows.flatMap((row) => (row.kind === "decision" ? row.item.id : [])),
    [question.id, second.id],
  );
  assert.equal(inboxRows(raw, index()).rows, raw);
});

test("an explicit jump can recover a decision outside loaded history, never a second copy", () => {
  const records = index(question);
  assert.equal(missingDecision(records, new Set(), undefined), undefined);
  assert.equal(missingDecision(records, new Set(), "inb-2"), undefined);
  assert.equal(missingDecision(records, new Set(), question.id)?.item, question);
  const { seen } = inboxRows(reduceTranscript([ask]), records);
  assert.equal(missingDecision(records, seen, question.id), undefined);
});

test("recovery, the live tail and settled history use one decision key", () => {
  const records = index(question);
  const settled = reduceSettledTranscript([ask]);
  const live = splitLiveTranscript(settled, {
    busy: true,
    partialText: "",
    activeTools: [],
    partialToolCalls: [],
  });
  const fallback = missingDecision(records, new Set(), question.id);
  assert.ok(fallback);
  const prefix = inboxRows(live.prefix, records);
  const tail = inboxRows(live.tail, records, prefix.seen);
  assert.equal(prefix.seen.has(question.id), false);
  assert.equal(missingDecision(records, tail.seen, question.id), undefined);
  const finished = inboxRows(splitLiveTranscript(settled).prefix, records);
  for (const { rows } of [tail, finished]) {
    assert.deepEqual(
      rows.filter((row) => row.kind === "decision").map((row) => row.key),
      [fallback.key],
    );
  }
});

test("a final ask leaves ongoing thinking visible after the decision", () => {
  const live = {
    busy: true,
    partialText: "",
    partialThinking: "Keep going",
    partialToolCalls: [],
    activeTools: [],
  };
  const { rows } = inboxRows(reduceTranscript([ask], live), index(question));
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["assistant", "decision", "assistant"],
  );
  assert.deepEqual(rows.at(-1), reduceTranscript([], live).at(-1));
  const following = { ...live, partialToolCalls: [call("next", "read")] };
  const { rows: continued } = inboxRows(reduceTranscript([ask], following), index(question));
  assert.deepEqual(
    continued.map((row) => row.kind),
    ["assistant", "decision", "worked"],
  );
  const work = continued.at(-1);
  assert.ok(work?.kind === "worked");
  assert.equal(work.liveThinking, live.partialThinking);
});

test("search and quotes address the rendered decision and the matching step, not the removed notice", () => {
  const items = [{ question: "Docs?" }, { question: "What about macOS? macOS paths?" }];
  const pending: InboxItem = {
    ...question,
    payload: { kind: "question", items },
  };
  const { rows } = inboxRows(reduceTranscript([ask]), index(pending));
  assert.deepEqual(
    findMatches(rows, "macOS").map(({ key, questionIndex, occurrence }) => [
      key,
      questionIndex,
      occurrence,
    ]),
    [
      ["inbox:inb-1", 1, 0],
      ["inbox:inb-1", 1, 1],
    ],
  );
  const resolved: InboxItem = {
    ...pending,
    status: "answered",
    payload: { kind: "question", items, answers: ["No", "Keep the appendix"] },
  };
  const reply = {
    ...ask,
    id: 3,
    model: [{ role: "user", content: "> Keep the appendix\n\nWhich file?" }],
  };
  const result = inboxRows(reduceTranscript([ask, notice, reply]), index(resolved));
  const quotes = buildQuotedTargets(result.rows, (text) => /^> (.+)/.exec(text)?.[1]);
  assert.deepEqual(quotes.get("3:0"), { key: "inbox:inb-1", questionIndex: 1 });
  assert.equal(findMatches(result.rows, "appendix")[0]?.questionIndex, 1);
});
