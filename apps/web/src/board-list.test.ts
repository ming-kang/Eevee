import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  QuestionId,
  type RouterQuestion,
  TicketId,
  type TicketSummary,
  WorkerId,
} from "@eevee/protocol";
import { TICKET_STATE_LABELS, ticketState } from "./board.ts";
import {
  boardPendingQuestions,
  boardTicketGroups,
  pendingTicketQuestions,
  questionSubject,
  ticketZones,
} from "./board-list-core.ts";
import { localTicketMatches, matchSelection } from "./ticket-search-core.ts";

function ticket(
  serial: number,
  title: string,
  options: Partial<
    Pick<
      TicketSummary,
      | "activity"
      | "closedAt"
      | "preview"
      | "lastWorker"
      | "activeTasks"
      | "todoProgress"
      | "revision"
      | "contentUpdatedAt"
    >
  > = {},
  updatedAt = 1,
): TicketSummary {
  return {
    id: TicketId.from(serial),
    title,
    revision: 1,
    contentUpdatedAt: 1,
    todoProgress: { total: 0, completed: 0 },
    ...options,
    activeTasks: options.activeTasks ?? 0,
    failedTasks: 0,
    createdAt: 1,
    updatedAt,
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

test("the board uses open placement across activity and question states, and closed time for history", () => {
  const tickets = [
    ticket(1, "idle", { activity: "idle" }, 100),
    ticket(2, "running", { activity: "running" }, 300),
    ticket(3, "asks", { activity: "idle" }, 1),
    ticket(4, "pinned", { activity: "running" }, 2),
    ticket(5, "closed first", { closedAt: 105 }, 200),
    ticket(6, "closed later", { closedAt: 110 }, 110),
  ];
  const order = { order: ids(1, 2), pinned: ids(5, 4) };
  const groups = boardTicketGroups(tickets, order);
  assert.deepEqual(Object.keys(groups), ["open", "closed"]);
  assert.deepEqual(
    groups.open.map(({ id }) => id),
    ids(4, 3, 1, 2),
  );
  assert.deepEqual(
    groups.closed.map(({ id }) => id),
    ids(6, 5),
  );
  const zones = ticketZones(groups.open, order);
  for (const id of ids(3, 1, 2)) assert.deepEqual(zones.get(id), ids(3, 1, 2));
  assert.deepEqual(zones.get(TicketId.from(4)), ids(4));
  assert.equal(zones.has(TicketId.from(5)), false);
  assert.deepEqual(boardTicketGroups([], unordered), { open: [], closed: [] });
});

test("the board lists all pending questions newest first and indexes only ticket questions", () => {
  const id = TicketId.from(1);
  const { ticketId: _, ...general } = question(1, id, "Which **region**?", 5);
  const older = question(2, id, "Which date?", 3);
  const latest = question(3, id, "Which version?", 9);
  const other = question(4, TicketId.from(2), "Mine?", 4);
  const { pendingQuestions, pendingByTicket } = boardPendingQuestions([
    older,
    general,
    question(5, id, "Resolved?", 20, "answered"),
    other,
    latest,
    { ...general, id: QuestionId.from(6), status: "withdrawn" },
  ]);
  assert.deepEqual(pendingQuestions, [latest, general, other, older]);
  assert.deepEqual(
    pendingByTicket,
    new Map([
      [id, [latest, older]],
      [other.ticketId, [other]],
    ]),
  );
  assert.equal(questionSubject(general), "Which region?");
});

test("board search finds a pending question linked to the ticket, not past decisions", () => {
  const item = ticket(14, "paper", { preview: "Paper requirements" });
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
  assert.deepEqual(matchSelection({ ticketId: item.id, where: "content", text: "Paper" }), {
    id: item.id,
  });
});

test("board search matches across title, id, preview and last Worker reply or failure", () => {
  const first = ticket(
    14,
    "Paper check",
    {
      closedAt: 100,
      preview: "Check paper",
      lastWorker: { workerId: WorkerId.from(2), title: "Reviewer", text: "Fixed 7 layout issues" },
    },
    100,
  );
  const second = ticket(
    15,
    "LaTeX build",
    {
      activity: "running",
      preview: "Build LaTeX",
      lastWorker: { workerId: WorkerId.from(2), title: "Compiler", text: "Running pdflatex" },
    },
    200,
  );
  assert.deepEqual(localTicketMatches([first, second], "w-2", []), [
    {
      ticket: second,
      match: { ticketId: second.id, where: "worker", workerId: WorkerId.from(2), text: "w-2" },
    },
    {
      ticket: first,
      match: { ticketId: first.id, where: "worker", workerId: WorkerId.from(2), text: "w-2" },
    },
  ]);
  assert.deepEqual(
    localTicketMatches([first, second], "layout", []).map((item) => item.ticket.id),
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

test("ticket detail still gets newest pending questions first, only for open tickets", () => {
  const item = ticket(17, "Plan");
  const first = question(1, item.id, "Which date?", 10);
  const second = question(2, item.id, "Which **route**?", 20);
  const questions = [first, question(3, item.id, "Old?", 30, "answered"), second];
  assert.deepEqual(pendingTicketQuestions(item, questions), [second, first]);
  assert.deepEqual(pendingTicketQuestions({ ...item, closedAt: 40 }, questions), []);
});

const source = readFileSync(new URL("./board-list.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("./styles/board-list.css", import.meta.url), "utf8");

test("open and closed sections page independently; project questions stay outside them", () => {
  const workbench = readFileSync(new URL("./workbench.tsx", import.meta.url), "utf8");
  assert.match(workbench, /\.board-list-section\[data-board-group="open"\]/);
  assert.match(source, /data-board-group="open"/);
  assert.match(source, /data-board-group="closed"/);
  assert.match(source, /t\("Open tickets"\)/);
  assert.match(source, /t\("Closed tickets"\)/);
  assert.doesNotMatch(source, /earlierOpen|Needs attention|Recently closed|\bhasOpenWork\b/);
  assert.match(source, /paginateSlice\(open,/);
  assert.match(source, /paginateSlice\(closed,/);
  assert.match(source, /paginationItems\(page, pageCount, compact\)/);
  assert.match(source, /aria-current=.*"page"/);
  assert.doesNotMatch(source, /scrollIntoView/);
});

test("the questions card and ticket shortcuts go directly to answers outside the ticket link", () => {
  assert.match(source, /board-questions-section[\s\S]*t\("Questions"\)/);
  assert.match(source, /openQuestion\(question.id\)/);
  assert.match(source, /aria-expanded=\{expanded\}[\s\S]*t\("\{count\} more"/);
  const tail = source.slice(source.indexOf("</PlaceLink>"));
  assert.match(tail, /className="board-question-mark"[\s\S]*openQuestion\(firstPending.id\)/);
  assert.match(source, /t\("\{count\} pending questions"/);
});

test("ticket tails reserve columns even when there is no run, count, question or pin", () => {
  assert.match(source, /className="board-run-slot" aria-hidden="true">\s*\{runDescId &&/);
  assert.match(source, /className="board-question-slot">\s*\{firstPending &&/);
  assert.match(
    css,
    /\.ticket-tail\s*\{[^}]*grid-template-columns: auto repeat\(3, var\(--tail-slot\)\)/,
  );
  assert.match(css, /\.ticket-tools\s*\{[^}]*grid-column: -2/);
  assert.match(css, /\.board-run-slot\s*\{[^}]*tabular-nums[^}]*grid-template-columns: 15px 2ch/);
});

test("question and menu buttons share hit boxes and icon sizes", () => {
  assert.match(css, /:is\(\.board-question-mark, \.ticket-menu\)\s*\{[^}]*size-\(--tail-slot\)/);
  assert.match(css, /:is\(\.board-question-mark, \.ticket-menu\) > svg\s*\{[^}]*size-\[18px\]/);
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*--tail-slot: [^;]*44px/);
  assert.doesNotMatch(css, /\.board-question-mark[^{}]*\{[^}]*(?:-mx-|margin:\s*-)/);
});

test("only the running ring spins, unless reduced motion is requested", () => {
  assert.match(source, /aria-label=\{ticket.title\}[\s\S]*aria-describedby=\{runDescId\}/);
  assert.match(source, /className="sr-only" id=\{runDescId\}[\s\S]*t\("\{count\} running Workers"/);
  assert.match(source, /runningWorkerCount > 1/);
  assert.match(source, /viewBox="0 0 16 16" width="15" height="15"/);
  assert.match(css, /\.board-run-slot\s*\{[^}]*pointer-events-none/);
  assert.doesNotMatch(css, /\.board-(?:worker-run|run-slot)\s*\{[^}]*animation/);
  assert.match(css, /@keyframes board-run-spin\s*\{\s*to\s*\{\s*transform: rotate\(360deg\)/);
  assert.match(
    css,
    /\.board-worker-run > svg\s*\{[^}]*animation: board-run-spin [\d.]+s linear infinite/,
  );
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.board-worker-run > svg\s*\{\s*animation: none/,
  );
});

test("pagers stay at the bottom of their own group in a single row", () => {
  const pager = css.match(/\.board-pager\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.doesNotMatch(pager, /sticky|fixed|absolute/);
  assert.match(pager, /flex-nowrap/);
});

test("rows are single-line title links with a compact hit only in search", () => {
  assert.doesNotMatch(
    source + css,
    /RelativeTime|ticket-summary|ticket-time|ticket-preview|ticket-checklist|ticket-side/,
  );
  assert.match(source, /aria-label=\{ticket.title\}/);
  assert.match(source, /matchSelection\(match\)/);
  assert.match(source, /match\.text.*ticket\.title[\s\S]*className="ticket-search-hit"/);
  assert.match(css, /\.board-list \.ticket-title\s*\{[^}]*truncate/);
  assert.match(css, /\.ticket-row\[data-closed\] \.ticket-title\s*\{[^}]*text-muted/);
  assert.doesNotMatch(css, /float-right|float:\s*right/);
});

test("row actions keep pinning and ordering and confirm before closing, but reopen directly", () => {
  assert.match(source, /label: pinned \? "Unpin ticket" : "Pin ticket"/);
  for (const label of ["Move up", "Move down", "Close ticket", "Reopen"]) {
    assert.ok(source.includes(`label: "${label}"`));
  }
  assert.match(source, /<ConfirmDialog[\s\S]*onConfirm=[\s\S]*api\.closeTicket\(/);
  assert.match(source, /api\.openTicket\(/);
  assert.doesNotMatch(source, /Quote in chat|askAbout|webLink|copyText/);
});

test("the ticket link supports opening, dragging to mention and keyboard reordering without a handle", () => {
  const link = source.slice(
    source.indexOf('className="ticket-open"'),
    source.indexOf("</PlaceLink>"),
  );
  assert.match(link, /href=\{ticketAddress\(projectId, destination\)\}/);
  assert.match(link, /draggable/);
  assert.match(link, /setData\(TICKET_DRAG, ticket.id\)/);
  assert.match(link, /ariaShortcut\("moveTicket"\)/);
  assert.match(link, /matchesShortcut\(event, "moveTicket"\)/);
  assert.doesNotMatch(source, /ticket-grip|GripVertical/);
});

test("ticket states and labels are question, running, open and closed", () => {
  const open = ticket(3, "Terms", { activity: "idle" });
  const running = ticket(4, "Run", { activity: "running" });
  const closed = ticket(5, "Closed", { closedAt: 5, activity: "running" });
  assert.equal(TICKET_STATE_LABELS[ticketState(open)], "To do");
  assert.equal(TICKET_STATE_LABELS[ticketState(running)], "Running");
  assert.equal(TICKET_STATE_LABELS[ticketState(closed)], "Closed");
  assert.equal(ticketState(running, true), "question");
  assert.equal(ticketState(closed, true), "closed");
  assert.deepEqual(Object.fromEntries(Object.entries(ticket(19, "todos").todoProgress)), {
    total: 0,
    completed: 0,
  });
});
