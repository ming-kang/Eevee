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
import { estimateTokens, QuestionId, TicketId, WorkerId } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND, RouterDispatchEntry } from "../src/docs.ts";
import { resourceLines } from "../src/extensions/router-read.ts";
import { searchPreview } from "../src/history/excerpt.ts";
import { projectExchanges } from "../src/history/projection.ts";
import { readRange } from "../src/history/read.ts";
import { eventHeader, type RouterHistoryEvent } from "../src/history/records.ts";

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
      ["report", "first"],
      ["report", "second"],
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
  assert.equal(events[6]?.report?.answerEntryId, 40);
  assert.equal(events[7]?.report?.status, "blocked");
});

test("Router read resolves note links without a history index or history tool", async (t) => {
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
  const { id } = await project.notes.edit({ text: "First\nOriginal line" });
  for (const path of [`eevee:${id}`, "eevee:m-1"]) {
    await project.router.send(path);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
  }
  assert.ok(tools.includes("read") && !tools.includes("history"));
  assert.equal(results[0], "Original line");
  assert.match(results[1] ?? "", /History is unavailable/);
});

test("message reads are line-based and bounded, with character paging for an oversized line", () => {
  const path = "eevee:m-27";
  const page = resourceLines("before\noriginal\nafter", { path, offset: 2, limit: 1 }, "message");
  assert.equal(page.output[0]?.text, "original");
  assert.equal(page.structuredOutput, "original");
  assert.match(page.diagnostics[0]?.message ?? "", /offset=3/);
  assert.throws(() => resourceLines("line", { path, offset: 2 }, "message"), /beyond end/);
  const long = resourceLines("界".repeat(20_000), { path }, "message");
  assert.equal(long.structuredOutput, "界".repeat(Math.floor((50 * 1024) / 3)));
  assert.match(long.diagnostics[0]?.message ?? "", /history read/);
});

test("character paging keeps the message address and never splits a Unicode character", () => {
  const event: RouterHistoryEvent = { id: 0, source: "user", entryId: 27, at: now, text: "" };
  const header = eventHeader(event);
  event.text = `${"a".repeat(15_999 - header.length)}🚀 end`;
  const index = {
    countBefore: () => 0,
    read: () => [event],
    position: () => ({ count: 1, through: 27 }),
  };
  const first = readRange(index, "eevee:m-27", 0, 0);
  assert.ok(first.isWellFormed());
  const continuation = /\n\[Continue with range=(eevee:m-27) offset=(\d+)\]$/.exec(first);
  assert.ok(continuation?.[1]);
  const second = readRange(index, continuation[1], 0, Number(continuation[2]));
  assert.equal(first.slice(0, continuation.index) + second, header + event.text);
  assert.throws(() => readRange(index, "eevee:m-26", 0, 0), /No such Router message/);
  event.source = "report";
  assert.throws(() => readRange(index, "eevee:m-27", 0, 0), /No such Router message/);
});

test("search shows the matching passage without losing the speaker, Ticket or original spelling", () => {
  const text = `开头${"İ".repeat(500)}前因🌟 CAFÉ 后果${"🚀".repeat(1100)}结尾`;
  const hit = {
    id: 42,
    entryId: 43,
    at: now,
    text,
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
