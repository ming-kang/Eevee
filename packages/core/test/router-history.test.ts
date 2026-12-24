import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getCurrentTools,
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
import {
  estimateTokens,
  QuestionId,
  ROUTER_HISTORY_SOURCES,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, RouterDispatchEntry } from "../src/docs.ts";
import { resourceLines } from "../src/extensions/router-read.ts";
import { browseHistory } from "../src/history/browse.ts";
import { searchPreview } from "../src/history/excerpt.ts";
import { projectExchanges } from "../src/history/projection.ts";
import { readRange } from "../src/history/read.ts";
import {
  eventHeader,
  eventText,
  type RouterHistoryEvent,
  type RouterHistoryIndex,
} from "../src/history/records.ts";

import { fauxResponses, lastNonSystem, messageText, openTestProject } from "./project-fixture.ts";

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
  const entries: EntryRecord[] = [];
  let id = 0;
  const send = (kind: string, message: Message, data?: EntryRecord["data"]) => {
    entries.push({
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
        fauxText("Both pages."),
        fauxToolCall(
          "worker",
          {
            action: "start",
            profile: "Balanced",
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
            profile: "Balanced",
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
  entries.push({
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
  send(NOTICE_ENTRY_KIND, user("One model message covering both worker replies"), {
    type: "worker_replies",
    replies: [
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
  const events = entries.flatMap(projectExchanges);
  assert.deepEqual(
    events.map((event) => [event.source, event.text]),
    [
      ["user", "Check the layout.\nKeep the sidebar."],
      ["assistant", "I will check.\nBoth pages."],
      ["assistant", "Handing it off."],
      ["dispatch", "Inspect the toolbar"],
      ["worker", "Which screen?"],
      ["question", "Small screens"],
      ["reply", "first"],
      ["reply", "second"],
    ],
  );
  assert.deepEqual(
    events.slice(1, 3).map((e) => e.entryId),
    [2, 4],
  );
  assert.equal(events[3]?.ticketId, ticketId);
  assert.deepEqual(
    events.slice(3, 5).map((event) => [event.workerId, event.dispatchNo]),
    [
      [WorkerId.from(2), 1],
      [WorkerId.from(2), 1],
    ],
  );
  assert.equal(events[6]?.reply?.answerEntryId, 40);
  assert.equal(events[7]?.reply?.status, "blocked");
  for (const event of events.slice(6)) {
    const header = eventHeader({ id: 0, ...event });
    assert.doesNotMatch(header, /eevee:w-\d+\/report|eevee:w-\d+\/result/);
  }
  assert.ok(events[6]);
  assert.match(eventText({ ...events[6], id: 6 }), /reply=w-2:40/);
});

test("Router read reports unavailable message history when the index is disabled", async (t) => {
  let tools: string[] = [];
  const results: string[] = [];
  const fixture = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user") {
        tools = getCurrentTools(ctx.messages).map((tool) => tool.name);
        return fauxAssistantMessage(
          [fauxToolCall("read", { path: messageText(last), offset: 2, limit: 1 })],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult") results.push(messageText(last));
      return fauxAssistantMessage("Done.");
    }),
  });
  t.after(() => fixture.close());
  const { project } = fixture;
  await project.router.send("eevee:m-1");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.ok(tools.includes("read") && !tools.includes("history"));
  assert.match(results[0] ?? "", /History is unavailable/);
});

test("message reads are line-based and bounded, with character paging for an oversized line", () => {
  const path = "eevee:m-27";
  const page = resourceLines("before\noriginal\nafter", { path, offset: 2, limit: 1 });
  assert.equal(page.output[0]?.text, "original");
  assert.equal(page.structuredOutput, "original");
  assert.match(page.diagnostics[0]?.message ?? "", /offset=3/);
  assert.throws(() => resourceLines("line", { path, offset: 2 }), /beyond end/);
  const long = resourceLines("界".repeat(20_000), { path });
  assert.equal(long.structuredOutput, "界".repeat(Math.floor((50 * 1024) / 3)));
  assert.match(long.diagnostics[0]?.message ?? "", /history read/);
});

test("character paging keeps the message address and never splits a Unicode character", () => {
  const event: RouterHistoryEvent = { id: 0, source: "user", entryId: 27, at: now, text: "" };
  const header = eventHeader(event);
  event.text = `${"a".repeat(15_999 - header.length)}🚀 end`;
  const index = {
    countBefore: (entryId: number) => (entryId > 27 ? 1 : 0),
    read: (start: number, end: number) => [event].slice(start, end),
    position: () => ({ count: 1, through: 27 }),
  };
  const first = readRange(index, "eevee:m-27", 0, 0);
  assert.ok(first.isWellFormed());
  const continuation = /\n\[Continue with range=(m-27) offset=(\d+)\]$/.exec(first);
  assert.ok(continuation?.[1]);
  const second = readRange(index, continuation[1], 0, Number(continuation[2]));
  assert.equal(first.slice(0, continuation.index) + second, header + event.text);
});

function eventIndex(events: readonly Pick<RouterHistoryEvent, "entryId" | "source" | "text">[]) {
  const rows = events.map((event, id): RouterHistoryEvent => ({ id, at: now, ...event }));
  return {
    countBefore: (entryId: number) => rows.filter((row) => row.entryId < entryId).length,
    read: (start: number, end: number) => rows.slice(start, end),
    position: () => ({ count: rows.length, through: rows.at(-1)?.entryId ?? 0 }),
  };
}

test("history reads address messages by their own number, alone or as a range", () => {
  const index = eventIndex([
    { entryId: 12, source: "user", text: "Pick a color" },
    { entryId: 16, source: "assistant", text: "Two options" },
    { entryId: 17, source: "user", text: "The second" },
    { entryId: 21, source: "reply", text: "Worker findings" },
    { entryId: 21, source: "reply", text: "More findings" },
  ]);
  const read = (range: string, around = 0) => readRange(index, range, around, 0);
  const pair = read("eevee:m-16..eevee:m-17");
  assert.match(
    pair,
    /^\[eevee:m-16 .* assistant\]\nTwo options\n\n\[eevee:m-17 .* user\]\nThe second$/,
  );
  for (const range of ["m-16..m-17", "eevee:m-16..m-17", "16..17", "m-15..m-20"])
    assert.equal(read(range), pair);
  assert.match(read("m-21"), /^\[m-21 .*\]\nWorker findings\n\n\[m-21 .*\]\nMore findings$/);
  assert.match(read("m-16", 1), /Pick a color[\s\S]*Two options[\s\S]*The second$/);
  assert.throws(() => read("m-14"), /Nothing at m-14\. Nearest: m-12 and m-16\./);
  assert.throws(() => read("m-99"), /Nothing at m-99\. Nearest: m-21\./);
  assert.throws(() => read("m-17..m-16"), /start at its earliest/);
  assert.throws(() => read("yesterday"), /such as m-42/);
});

test("nearby exchanges give way to the requested message, the farthest first", () => {
  const essay = (name: string) => `${name} ${"字".repeat(9000)} ${name} ending`;
  const index = eventIndex([
    { entryId: 1, source: "user", text: "Earlier question" },
    { entryId: 2, source: "assistant", text: essay("before") },
    { entryId: 3, source: "user", text: "Explain book repair" },
    { entryId: 4, source: "assistant", text: essay("after") },
  ]);
  const text = readRange(index, "m-3", 2, 0);
  assert.match(text, /Earlier question/);
  assert.match(text, /before 字+… \[\+\d+ characters: range=m-2\]/);
  assert.match(text, /Explain book repair[\s\S]*after ending$/);
});

test("search shows the matching passage without losing the speaker, Ticket or original spelling", () => {
  const text = `开头${"İ".repeat(500)}前因🌟 CAFÉ 后果${"🚀".repeat(1100)}结尾`;
  const hit = {
    id: 42,
    entryId: 43,
    at: now,
    text,
    source: "reply" as const,
    ticketId,
    workerId: WorkerId.from(2),
    reply: { status: "review" as const, workerId: WorkerId.from(2), answerEntryId: 40 },
  };
  const preview = searchPreview(hit, "café");
  assert.match(
    preview,
    /^\[m-43 .* reply t-1 Worker w-2 reply=w-2:40 review\]\n….*前因🌟 CAFÉ 后果.*…$/,
  );
  assert.doesNotMatch(preview, /\/report|\/result/);
  assert.ok(preview.isWellFormed());
  assert.ok(estimateTokens(preview) <= 200);
});

test("calendar summaries count raw replies without calling them reports", () => {
  assert.ok(ROUTER_HISTORY_SOURCES.includes("reply"));
  assert.ok(!(ROUTER_HISTORY_SOURCES as readonly string[]).includes("report"));
  const index = {
    calendar: () => [
      { date: "2026-12-14", total: 3, users: 1, replies: 2, firstUser: "Check the layout" },
    ],
  } as unknown as RouterHistoryIndex;
  const summary = browseHistory(index, "2026-12", { limit: 10, source: "reply" });
  assert.match(summary, /2026-12-14 {2}3 events \(1 user, 2 replies\) \| Check the layout/);
  assert.doesNotMatch(summary, /report/i);
});
