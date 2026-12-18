import assert from "node:assert/strict";
import { test } from "node:test";
import {
  QuestionId,
  type RouterQuestion,
  type Ticket,
  TicketId,
  TodoId,
  WorkerId,
} from "@eevee/protocol";
import { deliveryItems } from "./board.ts";
import {
  boardListActionSelection,
  boardListContent,
  boardTicketGroups,
  filterBoardTickets,
  outcomeHttpUrl,
  ticketTodoProgress,
} from "./board-list-core.ts";

function ticket(
  serial: number,
  title: string,
  status: Ticket["status"] = "draft",
  updatedAt = 1,
): Ticket {
  return {
    id: TicketId.from(serial),
    title,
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

function accepted(serial: number, title: string, updatedAt: number, run = 1): Ticket {
  return {
    ...ticket(serial, title, "done", updatedAt),
    acceptance: {
      reportWorkers: [WorkerId.from(run)],
      revision: 1,
      specVersion: 1,
      by: "router",
      at: updatedAt,
    },
  };
}

function question(
  serial: number,
  ticketId: TicketId,
  text: string,
  updatedAt = 1,
  status: RouterQuestion["status"] = "pending",
): RouterQuestion {
  return {
    id: QuestionId.from(serial),
    ticketId,
    items: [{ question: text }],
    status,
    createdAt: 1,
    updatedAt,
  };
}

test("board groups keep every ticket once and list the latest closed work under recent", () => {
  const tickets = [
    ticket(1, "draft", "draft", 100),
    ticket(2, "blocked", "blocked", 10),
    ticket(3, "failed", "failed", 400),
    ticket(4, "review", "review", 20),
    ticket(5, "running", "running", 300),
    accepted(6, "d1", 110),
    accepted(7, "d2", 120),
    accepted(8, "d3", 130),
    accepted(9, "d4", 140),
    accepted(10, "d5", 150),
    accepted(11, "d6", 160),
    ticket(12, "manual", "done", 450),
    ticket(13, "stopped", "stopped", 500),
  ];
  const groups = boardTicketGroups(tickets, {
    order: [TicketId.from(4)],
    pinned: [TicketId.from(2)],
  });
  assert.deepEqual(
    groups.ongoing.map(({ id }) => id),
    [TicketId.from(2), TicketId.from(4), TicketId.from(3), TicketId.from(5), TicketId.from(1)],
  );
  assert.deepEqual(
    groups.recent.map(({ id }) => id),
    [TicketId.from(13), TicketId.from(12), TicketId.from(11), TicketId.from(10), TicketId.from(9)],
  );
  assert.deepEqual(
    groups.earlier.map(({ id }) => id),
    [TicketId.from(8), TicketId.from(7), TicketId.from(6)],
  );
  const grouped = [...groups.ongoing, ...groups.recent, ...groups.earlier].map(({ id }) => id);
  assert.equal(new Set(grouped).size, tickets.length);
  assert.deepEqual([...grouped].sort(), tickets.map(({ id }) => id).sort());
});

test("board search finds the pending question shown on the ticket, not past decisions", () => {
  const item = ticket(14, "paper");
  const questions = [
    question(1, item.id, "Old draft?", 2, "answered"),
    question(2, item.id, "Use **Figure 6**?"),
    question(3, TicketId.from(20), "Different chart?"),
  ];
  assert.deepEqual(filterBoardTickets([item], "paper figure 6", questions), [item]);
  assert.deepEqual(filterBoardTickets([item], "old draft", questions), []);
  assert.deepEqual(filterBoardTickets([item], "chart", questions), []);
});

test("internal accepted tickets without conclusion or artifacts do not fall back to requirements or fake deliveries", () => {
  const internal = {
    ...accepted(15, "env", 20, 1),
    preview: "Check whether LaTeX compiles.",
  };
  const content = boardListContent(internal, []);
  assert.deepEqual(content.message, { kind: "acceptance", text: undefined });
  assert.deepEqual(content.actions, []);

  const withArtifacts = {
    ...accepted(16, "figs", 25, 2),
    acceptance: {
      reportWorkers: [WorkerId.from(2)],
      revision: 1,
      specVersion: 1,
      by: "router" as const,
      at: 25,
      artifacts: [
        { title: "Revised paper.pdf", path: "out/paper.pdf" },
        { title: "Live preview", href: "https://example.com/live" },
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

test("delivery positions are one-based and scoped to a frozen acceptance revision", () => {
  const previous = {
    by: "router" as const,
    at: 1,
    specVersion: 1,
    revision: 23,
    reportWorkers: [WorkerId.from(42)],
    artifacts: [{ title: "First" }, { title: "Second", workerId: WorkerId.from(42) }],
  };
  const later = { ...previous, revision: 25, artifacts: previous.artifacts.toReversed() };
  const item = deliveryItems(previous)[1];
  assert.ok(item);
  assert.equal(item.artifact.title, "Second");
  assert.equal(deliveryItems(later)[1]?.artifact.title, "First");
  const ticketId = TicketId.from(17);
  assert.deepEqual(
    boardListActionSelection(ticketId, {
      kind: "delivery",
      revision: item.revision,
      item: item.item,
    }),
    { kind: "ticket", id: ticketId, delivery: { revision: 23, item: 2 } },
  );
});

test("board search matches across title, id, conclusion, artifacts and active worker progress", () => {
  const first = {
    ...accepted(14, "paper", 100, 1),
    title: "Paper check",
    acceptance: {
      reportWorkers: [WorkerId.from(1)],
      revision: 1,
      specVersion: 1,
      by: "router" as const,
      at: 100,
      conclusion: "Fixed 7 layout issues",
      artifacts: [{ title: "Figure 6", path: "figs/fig6.png" }],
    },
  };
  const second = {
    ...ticket(15, "env", "running", 200),
    title: "LaTeX build",
    workerProgress: [
      {
        workerId: WorkerId.from(2),
        dispatchNo: 1,
        title: "Compiler",
        progress: "Running pdflatex",
      },
    ],
  };
  assert.equal(filterBoardTickets([first, second], "   "), undefined);
  assert.deepEqual(filterBoardTickets([first, second], "w-2"), [second]);
  assert.deepEqual(
    filterBoardTickets([first, second], "fig6")?.map((item) => item.id),
    [TicketId.from(14)],
  );
  assert.deepEqual(
    filterBoardTickets([first, second], "pdflatex latex")?.map((item) => item.id),
    [TicketId.from(15)],
  );
  assert.deepEqual(
    filterBoardTickets([first, second], TicketId.from(14))?.map((item) => item.id),
    [TicketId.from(14)],
  );
});

test("the latest pending question for the Ticket outranks progress and services", () => {
  const running = {
    ...ticket(17, "run", "running", 10),
    activeTasks: 2,
    workerProgress: [
      { workerId: WorkerId.from(1), dispatchNo: 1, title: "Input", progress: "Testing" },
    ],
  };
  const older = question(4, running.id, "Older question?", 100);
  const newer = question(5, running.id, "Newer **question**?", 400);
  const answered = question(6, running.id, "Answered?", 900, "answered");
  const withdrawn = question(7, running.id, "Withdrawn?", 950, "withdrawn");
  const otherTicket = question(8, TicketId.from(20), "Other question?", 990);
  const content = boardListContent(running, [otherTicket, withdrawn, older, answered, newer]);
  assert.deepEqual(content.message, { kind: "question", text: "Newer question?" });
  assert.deepEqual(content.actions, [{ kind: "question", id: newer.id }]);
  const withoutPending = boardListContent(running, [answered, withdrawn, otherTicket]);
  assert.equal(withoutPending.message.kind, "worker");
  assert.deepEqual(withoutPending.actions, [{ kind: "services" }]);
});

test("accepted work leads with its conclusion and links its delivery by acceptance revision", () => {
  const delivered = {
    ...accepted(18, "done", 20, 7),
    acceptance: {
      reportWorkers: [WorkerId.from(7), WorkerId.from(3)],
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
  const pending = question(9, delivered.id, "Still deciding?", 30);
  assert.deepEqual(boardListContent(delivered, [pending]).actions, [
    { kind: "question", id: pending.id },
  ]);
});

test("a failed run is not presented as a report or an outcome link", () => {
  const failed = {
    ...ticket(3, "failed", "failed", 10),
    preview: "Assignment mentions https://example.com/not-a-result",
    lastDispatch: {
      dispatchNo: 12,
      workerId: WorkerId.from(20),
      failure: { reason: "Browser crashed" },
    },
  };
  const content = boardListContent(failed, []);
  assert.deepEqual(content.message, { kind: "failure", text: "Browser crashed" });
  assert.deepEqual(content.actions, []);
});

test("running work shows a Worker title, progress, other Workers, services, and a safe result link", () => {
  const running = {
    ...ticket(17, "run", "running", 10),
    activeTasks: 1,
    workerProgress: [
      { workerId: WorkerId.from(1), dispatchNo: 1, title: "Input" },
      {
        workerId: WorkerId.from(2),
        dispatchNo: 1,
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
    ...ticket(19, "todos"),
    todos: [
      { id: TodoId.from(1), text: "One", done: true },
      { id: TodoId.from(2), text: "Two", done: false },
      { id: TodoId.from(3), text: "Three", done: true },
    ],
  };
  const before = structuredClone(item.todos);
  assert.deepEqual(ticketTodoProgress(item), { completed: 2, total: 3 });
  assert.deepEqual(item.todos, before);
});
