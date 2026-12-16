import assert from "node:assert/strict";
import { test } from "node:test";
import type { InboxItem, Ticket } from "@eevee/protocol";
import {
  boardListActionSelection,
  boardListContent,
  boardTicketGroups,
  outcomeHttpUrl,
  ticketTodoProgress,
} from "./board-list-core.ts";

function ticket(id: string, status: Ticket["status"] = "draft", updatedAt = 1): Ticket {
  return {
    id: `tk-${id}`,
    title: id,
    body: "",
    todos: [],
    status,
    workers: [],
    specVersion: 1,
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt,
    revision: 1,
  };
}

function accepted(id: string, updatedAt: number, run = 1): Ticket {
  return {
    ...ticket(id, "done", updatedAt),
    acceptance: {
      runs: [run],
      revision: 1,
      specVersion: 1,
      by: "router",
      at: updatedAt,
    },
  };
}

function inbox(
  id: string,
  ticketId: string,
  kind: InboxItem["kind"],
  updatedAt: number,
  status: InboxItem["status"] = "pending",
): InboxItem {
  const payload: InboxItem["payload"] =
    kind === "question"
      ? { kind, items: [{ question: `Question ${id}` }] }
      : kind === "review"
        ? { kind, summary: `Review ${id}`, reportRun: 3 }
        : { kind, message: `Failure ${id}` };
  return {
    id: `inb-${id}`,
    ticketId,
    kind,
    status,
    payload,
    createdAt: 1,
    updatedAt,
  };
}

test("board groups keep every ticket once and limit recent accepted deliveries", () => {
  const tickets = [
    ticket("draft", "draft", 100),
    ticket("blocked", "blocked", 10),
    ticket("failed", "failed", 400),
    ticket("review", "review", 20),
    ticket("running", "running", 300),
    accepted("d1", 110),
    accepted("d2", 120),
    accepted("d3", 130),
    accepted("d4", 140),
    accepted("d5", 150),
    accepted("d6", 160),
    ticket("manual", "done", 450),
    ticket("stopped", "stopped", 500),
  ];
  const groups = boardTicketGroups(tickets, {
    order: ["tk-review"],
    pinned: ["tk-blocked"],
  });
  assert.deepEqual(
    groups.ongoing.map(({ id }) => id),
    ["tk-blocked", "tk-review", "tk-failed", "tk-running", "tk-draft"],
  );
  assert.deepEqual(
    groups.recent.map(({ id }) => id),
    ["tk-d6", "tk-d5", "tk-d4", "tk-d3", "tk-d2"],
  );
  assert.deepEqual(
    groups.earlier.map(({ id }) => id),
    ["tk-stopped", "tk-manual", "tk-d1"],
  );
  const grouped = [...groups.ongoing, ...groups.recent, ...groups.earlier].map(({ id }) => id);
  assert.equal(new Set(grouped).size, tickets.length);
  assert.deepEqual([...grouped].sort(), tickets.map(({ id }) => id).sort());
});

test("pending Inbox outranks progress and services, with failures before questions and reviews", () => {
  const running = {
    ...ticket("run", "running", 10),
    activeTasks: 2,
    workerProgress: [{ conversationId: 1, run: 1, title: "Input", progress: "Testing" }],
  };
  const failure = inbox("failure", running.id, "failure", 100);
  const question = inbox("question", running.id, "question", 400);
  const review = inbox("review", running.id, "review", 500);
  const answered = inbox("answered", running.id, "failure", 900, "answered");
  const content = boardListContent(running, [review, answered, question, failure]);
  assert.deepEqual(content.message, { kind: "inbox", text: "Failure failure" });
  assert.deepEqual(content.actions, [{ kind: "inbox", item: failure }]);
  assert.deepEqual(boardListContent(running, [review, question]).actions, [
    { kind: "inbox", item: question },
  ]);
  const withoutPending = boardListContent(running, [answered]);
  assert.equal(withoutPending.message.kind, "worker");
  assert.deepEqual(withoutPending.actions, [{ kind: "services" }]);
});

test("accepted work leads with its conclusion and opens only acceptance evidence reports", () => {
  const delivered = {
    ...accepted("done", 20, 7),
    acceptance: {
      runs: [7, 3],
      conclusion: "Use **SQLite**. [Open demo](https://example.com/demo).",
      revision: 2,
      specVersion: 1,
      by: "router" as const,
      at: 20,
    },
    preview: "Original assignment",
  };
  const content = boardListContent(delivered, []);
  assert.deepEqual(content.message, {
    kind: "acceptance",
    text: "Use SQLite. Open demo.",
  });
  assert.deepEqual(content.actions, [
    { kind: "report", run: 7 },
    { kind: "link", href: "https://example.com/demo" },
  ]);
  const reportAction = content.actions[0];
  assert.ok(reportAction);
  assert.deepEqual(boardListActionSelection(delivered.id, reportAction), {
    kind: "ticket",
    id: delivered.id,
    resultFocus: { run: 7 },
  });
  const pending = inbox("acceptance", delivered.id, "question", 30);
  assert.deepEqual(boardListContent(delivered, [pending]).actions, [
    { kind: "inbox", item: pending },
  ]);
});

test("a failed run is not presented as a report or an outcome link", () => {
  const failed = {
    ...ticket("failed", "failed", 10),
    preview: "Assignment mentions https://example.com/not-a-result",
    run: { n: 12, failure: { reason: "Browser crashed" } },
  };
  const content = boardListContent(failed, []);
  assert.deepEqual(content.message, { kind: "failure", text: "Browser crashed" });
  assert.deepEqual(content.actions, []);
});

test("running work shows a Worker title, progress, other Workers, services, and a safe result link", () => {
  const running = {
    ...ticket("run", "running", 10),
    activeTasks: 1,
    workerProgress: [
      { conversationId: 1, run: 1, title: "Input" },
      {
        conversationId: 2,
        run: 1,
        title: "Preview",
        progress: "Homepage ready at https://example.com/preview",
      },
    ],
  };
  const content = boardListContent(running, []);
  assert.deepEqual(content.message, {
    kind: "worker",
    title: "Preview",
    progress: "Homepage ready at https://example.com/preview",
    more: 1,
  });
  assert.deepEqual(content.actions, [
    { kind: "services" },
    { kind: "link", href: "https://example.com/preview" },
  ]);
  const servicesAction = content.actions[0];
  assert.ok(servicesAction);
  assert.deepEqual(boardListActionSelection(running.id, servicesAction), {
    kind: "ticket",
    id: running.id,
    services: true,
  });
});

test("outcome links allow only explicit HTTP URLs and remove Markdown punctuation", () => {
  assert.equal(outcomeHttpUrl("javascript:alert(1)"), undefined);
  assert.equal(outcomeHttpUrl("file:///tmp/result.html"), undefined);
  assert.equal(outcomeHttpUrl("not a URL"), undefined);
  assert.equal(outcomeHttpUrl("[Preview](https://example.com/demo)."), "https://example.com/demo");
  assert.equal(outcomeHttpUrl("See <http://localhost:3000>."), "http://localhost:3000/");
  assert.equal(outcomeHttpUrl("https://example.com/ready，然后继续"), "https://example.com/ready");
});

test("to-do progress counts completed items without changing the snapshot", () => {
  const item = {
    ...ticket("todos"),
    todos: [
      { id: "t1", text: "One", done: true },
      { id: "t2", text: "Two", done: false },
      { id: "t3", text: "Three", done: true },
    ],
  };
  const before = structuredClone(item.todos);
  assert.deepEqual(ticketTodoProgress(item), { completed: 2, total: 3 });
  assert.deepEqual(item.todos, before);
});
