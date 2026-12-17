import assert from "node:assert/strict";
import { test } from "node:test";
import type { RouterQuestion, Ticket } from "@eevee/protocol";
import {
  boardListActionSelection,
  boardListContent,
  boardTicketGroups,
  filterBoardTickets,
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

function question(
  id: string,
  ticketId: string,
  text = `Question ${id}`,
  updatedAt = 1,
  status: RouterQuestion["status"] = "pending",
): RouterQuestion {
  return {
    id: `que-${id}`,
    ticketId,
    items: [{ question: text }],
    status,
    createdAt: 1,
    updatedAt,
  };
}

test("board groups keep every ticket once and list the latest closed work under recent", () => {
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
    ["tk-stopped", "tk-manual", "tk-d6", "tk-d5", "tk-d4"],
  );
  assert.deepEqual(
    groups.earlier.map(({ id }) => id),
    ["tk-d3", "tk-d2", "tk-d1"],
  );
  const grouped = [...groups.ongoing, ...groups.recent, ...groups.earlier].map(({ id }) => id);
  assert.equal(new Set(grouped).size, tickets.length);
  assert.deepEqual([...grouped].sort(), tickets.map(({ id }) => id).sort());
});

test("board search finds the pending question shown on the ticket, not past decisions", () => {
  const item = ticket("paper");
  const questions = [
    question("old", item.id, "Old draft?", 2, "answered"),
    question("pending", item.id, "Use **Figure 6**?"),
    question("elsewhere", "tk-other", "Different chart?"),
  ];
  assert.deepEqual(filterBoardTickets([item], "paper figure 6", questions), [item]);
  assert.deepEqual(filterBoardTickets([item], "old draft", questions), []);
  assert.deepEqual(filterBoardTickets([item], "chart", questions), []);
});

test("internal accepted tickets without conclusion or artifacts do not fall back to requirements or fake deliveries", () => {
  const internal = {
    ...accepted("env", 20, 1),
    preview: "Check whether LaTeX compiles.",
  };
  const content = boardListContent(internal, []);
  assert.deepEqual(content.message, { kind: "acceptance", text: undefined });
  assert.deepEqual(content.actions, []);

  const withArtifacts = {
    ...accepted("figs", 25, 2),
    acceptance: {
      runs: [2],
      revision: 1,
      specVersion: 1,
      by: "router" as const,
      at: 25,
      artifacts: [
        { id: "0123456789abcdef", title: "Revised paper.pdf", path: "out/paper.pdf" },
        { id: "fedcba9876543210", title: "Live preview", href: "https://example.com/live" },
      ],
    },
    preview: "Original requirements.",
  };
  const artifactContent = boardListContent(withArtifacts, []);
  assert.deepEqual(artifactContent.message, {
    kind: "acceptance",
    text: "Revised paper.pdf · Live preview",
  });
  assert.deepEqual(artifactContent.actions, [
    { kind: "delivery", revision: 1 },
    { kind: "link", href: "https://example.com/live" },
  ]);
});

test("board search matches across title, id, conclusion, artifacts and active worker progress", () => {
  const first = {
    ...accepted("paper", 100, 1),
    title: "Paper check",
    acceptance: {
      runs: [1],
      revision: 1,
      specVersion: 1,
      by: "router" as const,
      at: 100,
      conclusion: "Fixed 7 layout issues",
      artifacts: [{ id: "0123456789abcdef", title: "Figure 6", path: "figs/fig6.png" }],
    },
  };
  const second = {
    ...ticket("env", "running", 200),
    title: "LaTeX build",
    workerProgress: [
      { conversationId: 2, run: 1, title: "Compiler", progress: "Running pdflatex" },
    ],
  };
  assert.equal(filterBoardTickets([first, second], "   "), undefined);
  assert.deepEqual(
    filterBoardTickets([first, second], "fig6")?.map((item) => item.id),
    ["tk-paper"],
  );
  assert.deepEqual(
    filterBoardTickets([first, second], "pdflatex latex")?.map((item) => item.id),
    ["tk-env"],
  );
  assert.deepEqual(
    filterBoardTickets([first, second], "tk-paper")?.map((item) => item.id),
    ["tk-paper"],
  );
});

test("the latest pending question for the Ticket outranks progress and services", () => {
  const running = {
    ...ticket("run", "running", 10),
    activeTasks: 2,
    workerProgress: [{ conversationId: 1, run: 1, title: "Input", progress: "Testing" }],
  };
  const older = question("older", running.id, "Older question?", 100);
  const newer = question("newer", running.id, "Newer **question**?", 400);
  const answered = question("answered", running.id, "Answered?", 900, "answered");
  const withdrawn = question("withdrawn", running.id, "Withdrawn?", 950, "withdrawn");
  const otherTicket = question("other", "tk-other", "Other question?", 990);
  const content = boardListContent(running, [otherTicket, withdrawn, older, answered, newer]);
  assert.deepEqual(content.message, { kind: "question", text: "Newer question?" });
  assert.deepEqual(content.actions, [{ kind: "question", id: newer.id }]);
  const withoutPending = boardListContent(running, [answered, withdrawn, otherTicket]);
  assert.equal(withoutPending.message.kind, "worker");
  assert.deepEqual(withoutPending.actions, [{ kind: "services" }]);
});

test("accepted work leads with its conclusion and links its delivery by acceptance revision", () => {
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
    { kind: "delivery", revision: 2 },
    { kind: "link", href: "https://example.com/demo" },
  ]);
  const deliveryAction = content.actions[0];
  assert.ok(deliveryAction);
  assert.deepEqual(boardListActionSelection(delivered.id, deliveryAction), {
    kind: "ticket",
    id: delivered.id,
    delivery: { revision: 2 },
  });
  const pending = question("acceptance", delivered.id, "Still deciding?", 30);
  assert.deepEqual(boardListContent(delivered, [pending]).actions, [
    { kind: "question", id: pending.id },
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
