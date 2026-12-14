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
import { estimateTokens, workerMessagePrefix } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "../src/docs.ts";
import { nextDream, parseEpisodes } from "../src/memory/dreamer.ts";
import { ExchangeStream } from "../src/memory/projection.ts";
import { type Episode, type MemoryEvent, memoryDay } from "../src/memory/records.ts";
import { needsIdleRefresh } from "../src/memory/runtime.ts";
import { historyBudget, renderMemory } from "../src/memory/view.ts";
import { ticketReportContent } from "../src/notice.ts";

const now = Date.parse("2026-12-14T12:00:00Z");
const ticketId = "tk-abcd1234";
const user = (content: string): Message => ({ role: "user", content, timestamp: now });
const result = (toolCallId: string, text: string, isError = false): Message => ({
  role: "toolResult",
  toolName: "ticket",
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
        fauxToolCall("ticket", { action: "send", ticketId, message: "wrong" }, { id: "failed" }),
      ],
      { stopReason: "toolUse" },
    ),
  );
  send(ToolResultEntry.kind, result("failed", "error details", true));
  send(
    AssistantEntry.kind,
    fauxAssistantMessage(
      [
        fauxText("Handing it off."),
        fauxToolCall(
          "ticket",
          { action: "send", ticketId, message: "Inspect the toolbar" },
          { id: "ok" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
  );
  send(ToolResultEntry.kind, result("ok", "tool output"));
  send(NOTICE_ENTRY_KIND, user(`${workerMessagePrefix(ticketId)}Which screen?`), {
    type: "ticket_message",
    ticketId,
  });
  send(NOTICE_ENTRY_KIND, user("Small screens"), {
    type: "inbox_answered",
    inboxId: "inb-1",
    kind: "question",
  });
  send(
    NOTICE_ENTRY_KIND,
    { role: "user", content: ticketReportContent(["first", "second"]), timestamp: now },
    {
      type: "ticket_reports",
      reports: [
        { type: "ticket_report", ticketId, status: "review", conversationId: 2, answerEntryId: 40 },
        { type: "ticket_report", ticketId: "tk-1234abcd", status: "blocked", conversationId: 3 },
      ],
    },
  );
  const events = stream.take(0);
  assert.deepEqual(
    events.map((event) => [event.source, event.text]),
    [
      ["user", "Check the layout.\nKeep the sidebar."],
      ["assistant", "I will check.\n\nHanding it off."],
      ["dispatch", "Inspect the toolbar"],
      ["worker", "Which screen?"],
      ["inbox", "Small screens"],
      ["report", "first"],
      ["report", "second"],
    ],
  );
  assert.equal(events[2]?.ticketId, ticketId);
  assert.equal(events[5]?.report?.answerEntryId, 40);
  assert.equal(events[6]?.report?.status, "blocked");
});

function event(id: number, text: string, at = now): MemoryEvent {
  return { id, at, entryId: 1 + id, text, source: "user" };
}

function records(events: MemoryEvent[], activeDays = [memoryDay(now)]) {
  return {
    position: () => ({ count: events.length, through: events.length }),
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

test("Dreamer wakes on volume or quiet, never just to reconsider an unchanged unfinished discussion", () => {
  const short = records([event(0, "Thanks")]);
  const ongoing = records([event(0, "讨论".repeat(340))]);
  assert.equal(nextDream(short, undefined, 0, now + 90 * 60_000), undefined);
  assert.deepEqual(nextDream(ongoing, undefined, 0, now), { wait: 15 * 60_000 });
  const idle = nextDream(ongoing, undefined, 0, now + 15 * 60_000);
  assert.ok(idle && "events" in idle);
  assert.deepEqual(parseEpisodes('{"episodes":[],"unprocessedFrom":0}', idle), []);
  assert.equal(nextDream(ongoing, undefined, 1, now + 90 * 60_000), undefined);
  const large = nextDream(records([event(0, "讨论".repeat(1600))]), undefined, 0, now);
  assert.ok(large && "events" in large && !large.advance);
});

test("Dreamer may only publish an uninterrupted prefix with bounded summaries, preserving original times", () => {
  const events = [event(4, "why", now - 500), event(5, "because"), event(6, "new topic")];
  const batch = { events, advance: true };
  const one = {
    start: 4,
    end: 6,
    title: "Plan",
    brief: "Keep it",
    detailed: "Keep it for the rollout",
    importance: "high",
  };
  const payload = (episodes: unknown[], unprocessedFrom = 6) =>
    JSON.stringify({ episodes, unprocessedFrom });
  assert.deepEqual(parseEpisodes(payload([one]), batch), [
    { ...one, fromAt: now - 500, toAt: now },
  ]);
  for (const invalid of [
    payload([], 4),
    payload([one, one]),
    payload([{ ...one, start: 5 }]),
    payload([one], 7),
    payload([{ ...one, end: 8 }], 8),
    payload([{ ...one, brief: "错".repeat(121) }]),
  ]) {
    assert.throws(() => parseEpisodes(invalid, batch));
  }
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
