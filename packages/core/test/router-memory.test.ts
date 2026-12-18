import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type EntryId,
  type EntryRecord,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import { estimateTokens, QuestionId, TicketId, WorkerId } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, RouterDispatchEntry } from "../src/docs.ts";
import { ExchangeStream } from "../src/memory/projection.ts";
import { type Episode, type MemoryEvent, memoryDay } from "../src/memory/records.ts";
import { needsIdleRefresh } from "../src/memory/runtime.ts";
import { historyBudget, renderMemory, searchPreview } from "../src/memory/view.ts";

const now = Date.parse("2026-12-14T12:00:00Z");
const ticketId = TicketId.from(1);
const user = (content: string): Message => ({ role: "user", content, timestamp: now });
const result = (
  toolCallId: string,
  text: string,
  isError = false,
  toolName = "ticket",
): Message => ({
  role: "toolResult",
  toolName,
  toolCallId,
  content: [fauxText(text)],
  isError,
  timestamp: now,
});

test("the six exchange types preserve attribution without tool noise, failed dispatches or private reasoning", () => {
  const stream = new ExchangeStream();
  let id = 0;
  const send = (kind: string, message: Message, data?: EntryRecord["data"]) => {
    stream.push({
      id: ++id as EntryId,
      conversationId: ROOT_CONVERSATION_ID,
      kind,
      model: [message],
      data,
    });
  };
  send(UserEntry.kind, user("Check the layout.\nKeep the sidebar."));
  send(
    AssistantEntry.kind,
    fauxAssistantMessage(
      [
        fauxThinking("irrelevant"),
        fauxText("I will check."),
        fauxToolCall(
          "worker",
          {
            action: "start",
            ticketId,
            title: "Wrong",
            prompt: "wrong",
          },
          { id: "failed" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
  );
  send(ToolResultEntry.kind, result("failed", "error details", true, "worker"));
  send(
    AssistantEntry.kind,
    fauxAssistantMessage(
      [
        fauxText("Handing it off."),
        fauxToolCall(
          "worker",
          {
            action: "start",
            ticketId,
            title: "Toolbar",
            prompt: "Inspect the toolbar",
          },
          { id: "ok" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
  );
  stream.push({
    id: ++id as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: RouterDispatchEntry.kind,
    data: {
      callId: "ok",
      ticketId,
      workerId: WorkerId.from(2),
      dispatchNo: 1,
      text: "Inspect the toolbar",
      at: now,
    },
  });
  send(ToolResultEntry.kind, result("ok", "tool output", false, "worker"));
  send(NOTICE_ENTRY_KIND, user("Router-facing prompt"), {
    type: "ticket_message",
    body: "Which screen?",
    workerId: WorkerId.from(2),
    dispatchNo: 1,
    ticketId,
  });
  send(NOTICE_ENTRY_KIND, user("Small screens"), {
    type: "question_answered",
    questionId: QuestionId.from(1),
    questions: ["Which layouts?"],
    answers: ["Small screens"],
  });
  send(NOTICE_ENTRY_KIND, user("One model message covering both reports"), {
    type: "ticket_reports",
    reports: [
      {
        title: "A",
        body: "first",
        editedPaths: [],
        dispatchNo: 1,
        ticketId,
        status: "review",
        workerId: WorkerId.from(2),
        answerEntryId: 40,
      },
      {
        title: "B",
        body: "second",
        editedPaths: [],
        dispatchNo: 1,
        ticketId: TicketId.from(2),
        status: "blocked",
        workerId: WorkerId.from(3),
      },
    ],
  });
  const events = stream.take(0);
  assert.deepEqual(
    events.map((event) => [event.source, event.text]),
    [
      ["user", "Check the layout.\nKeep the sidebar."],
      ["assistant", "I will check.\n\nHanding it off."],
      ["dispatch", "Inspect the toolbar"],
      ["worker", "Which screen?"],
      ["question", "Small screens"],
      ["report", "first"],
      ["report", "second"],
    ],
  );
  assert.equal(events[2]?.ticketId, ticketId);
  assert.deepEqual(
    events.slice(2, 4).map((event) => [event.workerId, event.dispatchNo]),
    [
      [WorkerId.from(2), 1],
      [WorkerId.from(2), 1],
    ],
  );
  assert.equal(events[5]?.report?.answerEntryId, 40);
  assert.equal(events[6]?.report?.status, "blocked");
});

function event(id: number, text: string, at = now): MemoryEvent {
  return { id, at, entryId: 1 + id, text, source: "user" };
}

function records(events: MemoryEvent[], activeDays = [memoryDay(now)]) {
  return {
    read: (start: number, end: number) => events.slice(start, end),
    activeDays: () => activeDays,
  };
}

function episode(start: number, importance: Episode["importance"], at = now): Episode {
  return {
    start,
    end: start + 1,
    importance,
    fromAt: at,
    toAt: at,
    title: `Topic ${start}`,
    brief: `Reason ${start}`,
    detailed: `Details ${start}`,
  };
}

test("an early decision and ordinary work survive a day of newer confirmations", () => {
  const events = Array.from({ length: 30 }, (_, id) => event(id, "原文".repeat(500)));
  const episodes = events.map(({ id }) => episode(id, "low"));
  episodes[0] = { ...episode(0, "high"), detailed: "Keep the protocol to avoid breaking clients." };
  episodes[1] = episode(1, "normal");
  const view = renderMemory(records(events), episodes, events.length, 250);
  assert.match(view, /avoid breaking clients[\s\S]*Details 1[\s\S]*Reason 29/);
  assert.doesNotMatch(view, /Topic 2\b/);
  assert.ok(estimateTokens(view) <= 250);
});

test("within one priority, newer detail wins while presentation stays chronological", () => {
  const events = [event(0, "旧".repeat(200)), event(1, "新".repeat(200))];
  const episodes = events.map(({ id }) => ({
    ...episode(id, "normal"),
    detailed: `Details ${id} ${"内容".repeat(30)}`,
  }));
  const view = renderMemory(records(events), episodes, 2, 100);
  assert.match(view, /Reason 0[\s\S]*Details 1/);
  assert.doesNotMatch(view, /Details 0/);
});

test("search shows the matching passage without losing the speaker, Ticket or original spelling", () => {
  const text = `开头${"İ".repeat(500)}前因🌟 CAFÉ 后果${"🚀".repeat(1100)}结尾`;
  const hit = {
    ...event(42, text),
    source: "report" as const,
    ticketId,
    workerId: WorkerId.from(2),
    report: { status: "review" as const, workerId: WorkerId.from(2), answerEntryId: 40 },
  };
  const preview = searchPreview(hit, "café");
  assert.match(
    preview,
    /^\[42 .* report t-1 Worker w-2 eevee:w-2\/report review\]\n….*前因🌟 CAFÉ 后果.*…$/,
  );
  assert.ok(preview.isWellFormed());
  assert.ok(estimateTokens(preview) <= 200);
});

test("search shows the brief unless the match is only in the detailed account", () => {
  const hit = {
    ...episode(10, "high"),
    end: 15,
    detailed: `${"甲".repeat(220)}仍需确认：软键盘未测。${"乙".repeat(220)}`,
  };
  assert.match(searchPreview(hit, "topic"), /Topic 10\nReason 10/);
  const preview = searchPreview(hit, "软键盘");
  assert.match(preview, /^\[10\.\.14 .*\] Topic 10\n….*仍需确认：软键盘未测。.*…$/);
  assert.ok(estimateTokens(preview) <= 200);
});

test("only active days age episodes; irrelevant history stays hidden even with abundant space", () => {
  const old = now - 365 * 86_400_000;
  const events = [
    event(0, "temporary", old),
    event(1, "daily work", old),
    event(2, "a decision", old),
    event(3, "recent\nquestion"),
    event(4, "live"),
  ];
  const episodes = [
    episode(0, "low", old),
    episode(1, "normal", old),
    episode(2, "high", old),
    { ...episode(3, "normal"), end: 5 },
  ];
  const days = [memoryDay(now), memoryDay(old)];
  const afterVacation = renderMemory(records(events, days), episodes, 4, 40_000);
  assert.doesNotMatch(afterVacation, /temporary|Topic 0|live|Topic 3/);
  assert.match(afterVacation, /Reason 1[\s\S]*Details 2[\s\S]*recent\nquestion/);
  const busy = records(events, [
    ...Array.from({ length: 9 }, (_, i) => memoryDay(now - i * 86_400_000)),
    memoryDay(old),
  ]);
  const faded = renderMemory(busy, episodes, 4, 40_000);
  assert.match(faded, /Topic 1[\s\S]*Reason 2/);
  assert.doesNotMatch(faded, /Reason 1|Details 2/);
});

test("recent decisions retain details instead of yielding the whole budget to older titles", () => {
  const old = now - 86_400_000;
  const events = Array.from({ length: 80 }, (_, i) => event(i, "archive", old));
  events.push(event(80, `latest ${"long discussion".repeat(200)}`));
  const episodes = events.map((item) => episode(item.id, "normal", item.at));
  episodes[80] = {
    ...episode(80, "high"),
    detailed: `Details 80: ${"important reason ".repeat(8)}`,
  };
  const view = renderMemory(records(events, [memoryDay(now), memoryDay(old)]), episodes, 81, 260);
  assert.match(view, /Details 80/);
  assert.ok(estimateTokens(view) <= 260);
});

test("a large raw exchange cannot crowd out all history or exceed the budget", () => {
  assert.equal(historyBudget(1_000_000), 40_000);
  assert.equal(historyBudget(32_000), 3200);
  const raw = records([
    event(0, "Earlier decision"),
    event(1, "文".repeat(50_000)),
    event(2, "recent"),
  ]);
  const view = renderMemory(raw, [], 3, 1300);
  assert.ok(estimateTokens(view) <= 1300);
  assert.match(view, /Earlier decision[\s\S]*use memory read[\s\S]*recent/);
});

test("idle refresh requires both a cold conversation and substantial tool load", () => {
  const tool = result("large", "x".repeat(400_000));
  assert.equal(needsIdleRefresh([tool], now), false);
  assert.equal(needsIdleRefresh([user("x".repeat(400_000))], now + 3_600_000), false);
  assert.equal(needsIdleRefresh([tool], now + 3_600_000), true);
});
