import assert from "node:assert/strict";
import { test } from "node:test";
import {
  QuestionId,
  type RouterQuestion,
  type TicketActivity,
  TicketId,
  type TicketSummary,
  TodoId,
  WorkerId,
} from "@eevee/protocol";
import { deliveryItems, TICKET_STATE_LABELS, ticketState } from "./board.ts";
import {
  boardListContent,
  boardTicketGroups,
  outcomeHttpUrl,
  questionSubject,
  routerQuestions,
  ticketTodoProgress,
} from "./board-list-core.ts";
import { localTicketMatches } from "./ticket-search-core.ts";

function ticket(
  serial: number,
  title: string,
  status: TicketSummary["status"] = "open",
  updatedAt = 1,
): TicketSummary {
  return {
    id: TicketId.from(serial),
    title,
    todos: [],
    status,
    specVersion: 1,
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt,
    revision: 1,
  };
}

const working = (serial: number, title: string, activity: TicketActivity, updatedAt = 1) => ({
  ...ticket(serial, title, "open", updatedAt),
  activity,
});

function accepted(serial: number, title: string, updatedAt: number, run = 1): TicketSummary {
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

const unordered = { order: [], pinned: [] };
const ids = (...serials: number[]) => serials.map((serial) => TicketId.from(serial));

function groupIds(...args: Parameters<typeof boardTicketGroups>) {
  const { zones: _, ...groups } = boardTicketGroups(...args);
  return Object.fromEntries(
    Object.entries(groups).map(([name, tickets]) => [name, tickets.map(({ id }) => id)]),
  );
}

test("board groups lead with what needs the user and keep every ticket once", () => {
  const tickets = [
    ticket(1, "idle", "open", 100),
    ticket(2, "blocked", "blocked", 900),
    working(3, "failed", "failed", 400),
    working(4, "review", "replied", 20),
    working(5, "running", "running", 300),
    working(6, "stopping", "stopping", 310),
    ticket(7, "asks", "open", 1),
    working(8, "runs and asks", "running", 2),
    accepted(9, "d1", 110),
    accepted(10, "d2", 120),
    accepted(11, "d3", 130),
    accepted(12, "d4", 140),
    ticket(13, "manual", "done", 450),
    ticket(14, "stopped", "stopped", 500),
    accepted(15, "done and asks", 105),
  ];
  const questions = [
    question(1, TicketId.from(7), "Which one?"),
    question(2, TicketId.from(8), "Allowed?"),
    question(3, TicketId.from(15), "Ship it?"),
    question(4, TicketId.from(1), "Old?", 1, "answered"),
  ];
  const groups = groupIds(tickets, questions, unordered);
  assert.deepEqual(groups, {
    attention: ids(15, 8, 7, 2),
    active: ids(3, 6, 5, 4),
    idle: ids(1),
    aside: [],
    recent: ids(14, 13, 12, 11, 10),
    earlier: ids(9),
  });
  assert.equal(Object.values(groups).flat().length, tickets.length);
});

test("groups without tickets stay empty", () => {
  assert.deepEqual(groupIds([working(1, "only", "running")], [], unordered), {
    attention: [],
    active: ids(1),
    idle: [],
    aside: [],
    recent: [],
    earlier: [],
  });
});

test("a blocked ticket set aside leaves what needs the user until it asks something", () => {
  const tickets = [
    { ...ticket(1, "later", "blocked", 10), aside: true as const },
    { ...ticket(2, "asks", "blocked", 20), aside: true as const },
    ticket(3, "now", "blocked", 5),
  ];
  const groups = groupIds(tickets, [question(1, TicketId.from(2), "Which key?")], unordered);
  assert.deepEqual(groups.attention, ids(2, 3));
  assert.deepEqual(groups.aside, ids(1));
});

test("the Router's own questions are listed apart from those of a ticket", () => {
  const { ticketId: _, ...general } = question(1, TicketId.from(1), "Which **region**?", 5);
  const newer = { ...general, id: QuestionId.from(2), createdAt: 9 };
  const answered = { ...general, id: QuestionId.from(3), status: "answered" as const };
  const asked = routerQuestions([general, newer, answered, question(4, TicketId.from(1), "Mine?")]);
  assert.deepEqual(
    asked.map(({ id }) => id),
    [newer.id, general.id],
  );
  assert.equal(questionSubject(general), "Which region?");
});

test("pins and manual order apply inside a group and never outrank a question", () => {
  const tickets = [
    working(1, "a", "running", 100),
    working(2, "b", "running", 200),
    working(3, "new", "running", 300),
    working(4, "pinned", "running", 1),
    ticket(5, "blocked", "blocked", 900),
    ticket(6, "asks", "open", 1),
  ];
  const groups = groupIds(tickets, [question(1, TicketId.from(6), "Which?")], {
    order: ids(1, 5, 2),
    pinned: ids(5, 4),
  });
  assert.deepEqual(groups.active, ids(4, 3, 1, 2));
  assert.deepEqual(groups.attention, ids(6, 5));
});

test("tickets can only trade places where the move would show", () => {
  const tickets = [
    working(1, "a", "running", 5),
    working(2, "b", "replied", 4),
    working(3, "pinned", "running", 3),
    ticket(4, "idle", "open", 2),
    ticket(5, "asks", "open", 1),
    ticket(6, "blocked", "blocked", 1),
    ticket(7, "done", "done", 1),
  ];
  const { zones } = boardTicketGroups(tickets, [question(1, TicketId.from(5), "Which?")], {
    order: [],
    pinned: ids(3),
  });
  assert.deepEqual(zones.get(TicketId.from(1)), ids(1, 2));
  assert.deepEqual(zones.get(TicketId.from(2)), ids(1, 2));
  for (const id of ids(3, 4, 5, 6)) assert.deepEqual(zones.get(id), [id]);
  assert.equal(zones.has(TicketId.from(7)), false);
});

test("board search finds the pending question shown on the ticket, not past decisions", () => {
  const item = ticket(14, "paper");
  const questions = [
    question(1, item.id, "Old draft?", 2, "answered"),
    question(2, item.id, "Use **Figure 6**?"),
    question(3, TicketId.from(20), "Different chart?"),
  ];
  assert.deepEqual(localTicketMatches([item], "paper figure 6", questions), [
    { ticket: item, match: { ticketId: item.id, where: "question", text: "Use Figure 6?" } },
  ]);
  assert.deepEqual(localTicketMatches([item], "old draft", questions), []);
  assert.deepEqual(localTicketMatches([item], "chart", questions), []);
});

test("accepted tickets can show only a Router conclusion with no report Workers", () => {
  const record = accepted(15, "Direct work", 20, 1);
  assert.ok(record.acceptance);
  const done = {
    ...record,
    acceptance: {
      ...record.acceptance,
      reportWorkers: [],
      conclusion: "Router verified the change directly.",
    },
  };
  assert.deepEqual(boardListContent(done, []).message, {
    kind: "acceptance",
    text: "Router verified the change directly.",
  });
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
  assert.deepEqual(artifactContent.actions, [{ kind: "link", href: "https://example.com/live" }]);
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
  assert.deepEqual([item.revision, item.item], [23, 2]);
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
    ...working(15, "env", "running", 200),
    title: "LaTeX build",
    workerProgress: [
      {
        workerId: WorkerId.from(2),
        status: "running" as const,
        title: "Compiler",
        progress: "Running pdflatex",
      },
    ],
  };
  assert.deepEqual(localTicketMatches([first, second], "w-2", []), [
    {
      ticket: second,
      match: { ticketId: second.id, where: "worker", workerId: WorkerId.from(2), text: "w-2" },
    },
  ]);
  assert.deepEqual(
    localTicketMatches([first, second], "fig6", []).map((item) => item.ticket.id),
    [TicketId.from(14)],
  );
  assert.deepEqual(
    localTicketMatches([first, second], "pdflatex latex", []).map((item) => item.ticket.id),
    [TicketId.from(15)],
  );
  assert.deepEqual(
    localTicketMatches([first, second], TicketId.from(14), []).map((item) => item.ticket.id),
    [TicketId.from(14)],
  );
});

test("the latest pending question for the Ticket outranks progress and background tasks", () => {
  const running = {
    ...working(17, "run", "running", 10),
    activeTasks: 2,
    workerProgress: [
      {
        workerId: WorkerId.from(1),
        title: "Input",
        status: "running" as const,
        progress: "Testing",
      },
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
  assert.deepEqual(withoutPending.actions, [{ kind: "tasks" }]);
});

test("accepted work leads with its conclusion and offers the link in it", () => {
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
  assert.deepEqual(content.actions, [{ kind: "link", href: "https://example.com/demo" }]);
  const pending = question(9, delivered.id, "Still deciding?", 30);
  assert.deepEqual(boardListContent(delivered, [pending]).actions, [
    { kind: "question", id: pending.id },
  ]);
});

test("a failed run is not presented as a report or an outcome link", () => {
  const failed = {
    ...working(3, "failed", "failed", 10),
    preview: "Assignment mentions https://example.com/not-a-result",
    lastWorker: {
      workerId: WorkerId.from(20),
      title: "Try it",
      failure: { reason: "Browser crashed" },
    },
  };
  const content = boardListContent(failed, []);
  assert.deepEqual(content.message, {
    kind: "failure",
    title: "Try it",
    failure: { reason: "Browser crashed" },
  });
  assert.deepEqual(content.actions, []);
});

test("a blocked ticket shows the Router's reason, not what its Workers last said", () => {
  const blocked = {
    ...ticket(3, "Sign the build", "blocked"),
    blockedReason: "The certificate is missing.",
    preview: "Original requirements.",
    activity: "replied" as const,
    lastWorker: { workerId: WorkerId.from(20), title: "Sign", text: "Cannot sign." },
  };
  assert.deepEqual(boardListContent(blocked, []).message, {
    kind: "blocked",
    text: "The certificate is missing.",
  });
  assert.equal(ticketState(blocked), "blocked");
});

test("a ticket shows what came back and whether it still needs reading", () => {
  const lastWorker = { workerId: WorkerId.from(20), title: "Check terms", text: "Ends in March" };
  const replied = { ...working(3, "Terms", "replied"), preview: "Requirements.", lastWorker };
  assert.deepEqual(boardListContent(replied, []).message, {
    kind: "reply",
    title: "Check terms",
    text: "Ends in March",
  });
  const label = (row: TicketSummary) => TICKET_STATE_LABELS[ticketState(row)];
  assert.equal(label(replied), "Router review");
  assert.equal(label({ ...replied, activity: "reported" }), "Awaiting acceptance");
});

test("running work shows a Worker title, progress, other Workers, background tasks, and a safe result link", () => {
  const running = {
    ...working(17, "run", "running", 10),
    activeTasks: 1,
    workerProgress: [
      { workerId: WorkerId.from(1), title: "Input", status: "running" as const },
      {
        workerId: WorkerId.from(2),
        status: "running" as const,
        title: "Preview",
        progress: "Homepage ready at https://example.com/preview",
      },
    ],
  };
  const content = boardListContent(running, []);
  assert.deepEqual(content.message, {
    kind: "worker",
    status: "running",
    title: "Preview",
    progress: "Homepage ready at https://example.com/preview",
    more: 1,
  });
  assert.deepEqual(content.actions, [
    { kind: "tasks" },
    { kind: "link", href: "https://example.com/preview" },
  ]);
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
