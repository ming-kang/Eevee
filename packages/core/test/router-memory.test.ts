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
import { searchPreview } from "../src/memory/excerpt.ts";
import { ExchangeStream } from "../src/memory/projection.ts";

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
