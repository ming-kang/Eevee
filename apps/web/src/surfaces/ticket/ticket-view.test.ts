import assert from "node:assert/strict";
import { test } from "node:test";
import { isAnnotation, QuestionId, type RouterQuestion, TicketId } from "@eevee/protocol";
import {
  formatTicketTime,
  pendingQuestions,
  stripDuplicateHeading,
  ticketAnnotation,
} from "./ticket-view.ts";

test("only an identical leading H1 is replaced by the reading title", () => {
  assert.equal(stripDuplicateHeading("# 标题\n\n正文\n# 标题", "标题"), "正文\n# 标题");
  assert.equal(stripDuplicateHeading("# Title", "Title"), "");
  assert.equal(stripDuplicateHeading("  #\tTitle  \r\n \r\n    code\r\n", "Title"), "    code\r\n");
  for (const text of [
    "Title\nBody",
    "## Title\nBody",
    "# Other title\nBody",
    "# Title continues\nBody",
    "# **Title**\nBody",
    "Intro\n# Title\nBody",
    "    # Title\nBody",
    "#Title\nBody",
    "```md\n# Title\n```",
  ]) {
    assert.equal(stripDuplicateHeading(text, "Title"), text);
  }
});

test("the first call to answer is the oldest pending question on this ticket only", () => {
  const ticketId = TicketId.from(1);
  function question(id: number, fields?: Partial<RouterQuestion>): RouterQuestion {
    return {
      ticketId,
      id: QuestionId.from(id),
      status: "pending",
      items: [{ question: "Which option?" }],
      createdAt: id,
      updatedAt: id,
      ...fields,
    };
  }
  const questions = [
    question(1, { ticketId: undefined }),
    question(2, { ticketId: TicketId.from(2) }),
    question(3, { status: "answered" }),
    question(4, { status: "withdrawn" }),
    question(10, { createdAt: 5 }),
    question(6),
    question(5),
  ];
  const ids = pendingQuestions(Object.freeze(questions), ticketId).map((item) => item.id);
  assert.deepEqual(ids, ["q-5", "q-10", "q-6"]);
});

test("a ticket quote needs selected text and keeps its original ticket revision", () => {
  const source = { ticketId: TicketId.from(54), title: "工单标题", revision: 3 };
  assert.equal(ticketAnnotation(source, " \n\t "), undefined);
  const quote = ticketAnnotation(source, "  范围开始\n    code();\n范围结束  ");
  source.revision = 4;
  assert.ok(isAnnotation(quote));
  assert.deepEqual(quote, {
    source: { kind: "ticket", ticketId: "t-54", title: "工单标题", revision: 3 },
    excerpt: "范围开始\n    code();\n范围结束",
  });
});

test("formatTicketTime renders local YYYY/MM/DD HH:MM with padding", () => {
  assert.equal(formatTicketTime(new Date(2026, 11, 30, 7, 5, 0).getTime()), "2026/12/30 07:05");
  assert.equal(formatTicketTime(new Date(2026, 0, 2, 23, 59, 59).getTime()), "2026/01/02 23:59");
});
