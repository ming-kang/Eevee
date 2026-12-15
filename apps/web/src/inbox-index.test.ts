import assert from "node:assert/strict";
import { test } from "node:test";
import type { InboxItem, TicketSummary } from "@eevee/protocol";
import { ticketNoticeSelection } from "./board.ts";
import { groupInboxItems, inboxReviewRun, inboxSubject, inboxTicket } from "./inbox-index.ts";

function item(
  id: string,
  payload: InboxItem["payload"],
  status: InboxItem["status"] = "pending",
  ticketId?: string,
): InboxItem {
  return {
    id,
    kind: payload.kind,
    status,
    payload,
    ticketId,
    createdAt: 100,
    updatedAt: 200,
  };
}

function question(text: string, ...otherQuestions: string[]): InboxItem["payload"] {
  return {
    kind: "question",
    items: [text, ...otherQuestions].map((text) => ({ question: text })),
  };
}

function ticket(id: string, title: string): TicketSummary {
  return {
    id,
    title,
    specVersion: 1,
    status: "draft",
    todos: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 100,
    updatedAt: 200,
    revision: 1,
  };
}

test("reopening an answered review targets its original run, not the latest report", () => {
  const id = "tk-aaaaaaaa";
  const reportRun = 1;
  const review = item("inb-1", { kind: "review", summary: "Review A", reportRun }, "answered", id);
  const tickets = [ticket(id, "Second delivery")];
  assert.deepEqual(ticketNoticeSelection(id, tickets, inboxReviewRun(review)), {
    kind: "ticket",
    id,
    resultFocus: { run: reportRun },
  });
  assert.equal(ticketNoticeSelection(id, [], reportRun), undefined);
  assert.deepEqual(ticketNoticeSelection(id, tickets), { kind: "ticket", id });
});

test("groups pending questions and reviews, failures, and every resolved kind without reordering", () => {
  const answeredReview = item("inb-1", { kind: "review", summary: "Old review" }, "answered");
  const pendingQuestion = item("inb-2", question("Choose a layout"));
  const pendingFailure = item("inb-3", { kind: "failure", message: "Build failed" });
  const dismissedQuestion = item("inb-4", question("Old question"), "dismissed");
  const pendingReview = item("inb-5", { kind: "review", summary: "Review this" });
  const answeredFailure = item("inb-6", { kind: "failure", message: "Old failure" }, "answered");
  const items = [
    answeredReview,
    pendingQuestion,
    pendingFailure,
    dismissedQuestion,
    pendingReview,
    answeredFailure,
  ];

  const groups = groupInboxItems(items);
  assert.deepEqual(
    groups.waiting.map(({ id }) => id),
    ["inb-2", "inb-5"],
  );
  assert.deepEqual(
    groups.attention.map(({ id }) => id),
    ["inb-3"],
  );
  assert.deepEqual(
    groups.resolved.map(({ id }) => id),
    ["inb-1", "inb-4", "inb-6"],
  );
  assert.deepEqual(
    items.map(({ id }) => id),
    ["inb-1", "inb-2", "inb-3", "inb-4", "inb-5", "inb-6"],
  );
  assert.deepEqual(groupInboxItems([]), { waiting: [], attention: [], resolved: [] });
});

test("summarizes only the first question as one plain line", () => {
  const entry = item(
    "inb-1",
    question(
      "## Plan\n\nChoose **one** [layout](https://example.com).\nAdd a mobile fallback?",
      "This second question must not appear",
    ),
  );
  assert.equal(inboxSubject(entry), "Plan: Choose one layout. Add a mobile fallback?");
});

test("summarizes review and failure content without responses or failure detail", () => {
  const review = item("inb-1", {
    kind: "review",
    summary: "Ship **Friday**,\nplease.",
    response: "Approved",
  });
  const failure = item("inb-2", {
    kind: "failure",
    message: "Build failed in `web`.\nSee logs.",
    detail: "A private stack trace",
  });
  assert.equal(inboxSubject(review), "Ship Friday, please.");
  assert.equal(inboxSubject(failure), "Build failed in web. See logs.");
  assert.equal(inboxSubject(failure).includes("private"), false);
});

test("bounds long summaries without splitting Unicode or leaving newlines", () => {
  const entry = item("inb-1", question(`😀\n${"x".repeat(220)}`));
  const subject = inboxSubject(entry);
  assert.equal(Array.from(subject).length, 160);
  assert.equal(subject.startsWith("😀 x"), true);
  assert.equal(subject.endsWith("…"), true);
  assert.equal(subject.includes("\n"), false);
  assert.equal(inboxSubject(item("inb-2", question("```ts\nconst hidden = true;\n```"))), "—");
});

test("finds only the exact linked ticket and leaves Router items unlinked", () => {
  const tickets = [ticket("tk-aaaaaaaa", "Web app"), ticket("tk-bbbbbbbb", "Docs")];
  const linked = item("inb-1", question("Continue?"), "pending", "tk-bbbbbbbb");
  const missing = item("inb-2", question("Continue?"), "pending", "tk-cccccccc");
  const router = item("inb-3", question("Continue?"));
  assert.equal(inboxTicket(linked, tickets), tickets[1]);
  assert.equal(inboxTicket(missing, tickets), undefined);
  assert.equal(inboxTicket(router, tickets), undefined);
});
