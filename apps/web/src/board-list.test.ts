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
  boardListContent,
  boardListSummaryText,
  boardListTimestamp,
  boardTicketGroups,
  questionSubject,
  routerQuestions,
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

function groupIds(...args: Parameters<typeof boardTicketGroups>) {
  const { zones: _, ...groups } = boardTicketGroups(...args);
  return Object.fromEntries(
    Object.entries(groups).map(([name, tickets]) => [name, tickets.map(({ id }) => id)]),
  );
}

test("board groups are waiting-on-user, open running, open idle and one closed group", () => {
  const tickets = [
    ticket(1, "idle", { activity: "idle" }, 100),
    ticket(2, "running", { activity: "running" }, 300),
    ticket(3, "asks", { activity: "idle" }, 1),
    ticket(4, "runs and asks", { activity: "running" }, 2),
    ticket(5, "closed", { closedAt: 110 }, 110),
    ticket(6, "closed and pending", { closedAt: 105 }, 105),
  ];
  const questions = [
    question(1, TicketId.from(3), "Which one?"),
    question(2, TicketId.from(4), "Allowed?"),
    question(3, TicketId.from(6), "Stale question?"),
    question(4, TicketId.from(1), "Old?", 1, "answered"),
  ];
  const groups = groupIds(tickets, questions, unordered);
  assert.deepEqual(groups, {
    attention: ids(4, 3),
    active: ids(2),
    idle: ids(1),
    recent: ids(5, 6),
    earlier: [],
  });
  assert.equal(Object.values(groups).flat().length, tickets.length);
});

test("groups without tickets stay empty", () => {
  assert.deepEqual(groupIds([ticket(1, "only", { activity: "running" })], [], unordered), {
    attention: [],
    active: ids(1),
    idle: [],
    recent: [],
    earlier: [],
  });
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
    ticket(1, "a", { activity: "running" }, 100),
    ticket(2, "b", { activity: "running" }, 200),
    ticket(3, "new", { activity: "running" }, 300),
    ticket(4, "pinned", { activity: "running" }, 1),
    ticket(5, "other", { activity: "idle" }, 900),
    ticket(6, "asks", { activity: "idle" }, 1),
  ];
  const groups = groupIds(tickets, [question(1, TicketId.from(6), "Which?")], {
    order: ids(1, 5, 2),
    pinned: ids(5, 4),
  });
  assert.deepEqual(groups.active, ids(4, 3, 1, 2));
  assert.deepEqual(groups.attention, ids(6));
});

test("tickets can only trade places where the move would show", () => {
  const tickets = [
    ticket(1, "a", { activity: "running" }, 5),
    ticket(2, "b", { activity: "running" }, 4),
    ticket(3, "pinned", { activity: "running" }, 3),
    ticket(4, "idle", { activity: "idle" }, 2),
    ticket(5, "asks", { activity: "idle" }, 1),
    ticket(6, "closed", { closedAt: 1 }, 1),
  ];
  const { zones } = boardTicketGroups(tickets, [question(1, TicketId.from(5), "Which?")], {
    order: [],
    pinned: ids(3),
  });
  assert.deepEqual(zones.get(TicketId.from(1)), ids(1, 2));
  assert.deepEqual(zones.get(TicketId.from(2)), ids(1, 2));
  for (const id of ids(3, 4, 5)) assert.deepEqual(zones.get(id), [id]);
  assert.equal(zones.has(TicketId.from(6)), false);
});

test("board search finds the pending question shown on the ticket, not past decisions", () => {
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

test("each pending question has its own destination even when a ticket has a preview", () => {
  const item = ticket(17, "Plan", {
    preview: "Do not put this between a question and its answer.",
  });
  const first = question(1, item.id, "Which date?", 10);
  const second = question(2, item.id, "Which **route**?", 20);
  const questions = [first, question(3, item.id, "Old?", 30, "answered"), second];
  const content = boardListContent(item, questions);
  assert.deepEqual(content.pending, [second, first]);
  assert.equal(content.summary, undefined);
  assert.deepEqual(boardListContent({ ...item, closedAt: 40 }, questions).pending, []);
});

test("the latest pending question for the Ticket outranks replies and background tasks", () => {
  const running = ticket(
    17,
    "run",
    {
      activity: "running",
      activeTasks: 2,
      lastWorker: { workerId: WorkerId.from(1), title: "Input", text: "Testing" },
    },
    10,
  );
  const older = question(4, running.id, "Older question?", 100);
  const newer = question(5, running.id, "Newer **question**?", 400);
  const answered = question(6, running.id, "Answered?", 900, "answered");
  const withdrawn = question(7, running.id, "Withdrawn?", 950, "withdrawn");
  const otherTicket = question(8, TicketId.from(20), "Other question?", 990);
  const content = boardListContent(running, [otherTicket, withdrawn, older, answered, newer]);
  assert.deepEqual(content.pending, [newer, older]);
  assert.ok(content.pending[0]);
  assert.equal(questionSubject(content.pending[0]), "Newer question?");
  assert.equal(content.summary, undefined);
  const withoutPending = boardListContent(running, [answered, withdrawn, otherTicket]);
  assert.deepEqual(withoutPending.pending, []);
  assert.equal(withoutPending.summary, undefined);
});

test("worker replies never replace the summary and failures stay separate signals", () => {
  const replied = ticket(
    18,
    "demo",
    {
      activity: "idle",
      preview: "Use SQLite for ticket storage.",
      lastWorker: {
        workerId: WorkerId.from(2),
        title: "Demo",
        text: "Contradictory reply. Open https://example.com/demo",
      },
    },
    20,
  );
  const replyContent = boardListContent(replied, []);
  assert.equal(replyContent.summary, "Use SQLite for ticket storage.");
  assert.equal(replyContent.worker, replied.lastWorker);
  assert.equal(boardListContent(replied, [question(1, replied.id, "Which?")]).worker, undefined);

  const failed = ticket(
    3,
    "failed",
    {
      activity: "idle",
      preview: "Keep the ticket conclusion visible.",
      lastWorker: {
        workerId: WorkerId.from(20),
        title: "Try it",
        failure: { reason: "Browser crashed", detail: "exit 1" },
      },
    },
    10,
  );
  const failedContent = boardListContent(failed, []);
  assert.equal(failedContent.summary, "Keep the ticket conclusion visible.");
  assert.deepEqual(failedContent.worker?.failure, { reason: "Browser crashed", detail: "exit 1" });
  const closedFailed = { ...failed, closedAt: 11 };
  assert.equal(boardListContent(closedFailed, []).worker, undefined);
  assert.equal(boardListContent(closedFailed, []).summary, "Keep the ticket conclusion visible.");
});

test("closed rows keep the summary and never present old failures or stale answers", () => {
  const closed = {
    ...ticket(
      21,
      "协作权限实测",
      {
        closedAt: 50,
        preview: "同一工单内可以交接研究结果。",
        lastWorker: {
          workerId: WorkerId.from(3),
          title: "Reviewer",
          text: "已交接，见 https://example.com/report",
          failure: { reason: "late crash" },
        },
      },
      50,
    ),
  };
  const content = boardListContent(closed, [question(30, closed.id, "还要改吗？")]);
  assert.equal(content.summary, "同一工单内可以交接研究结果。");
  assert.deepEqual(content.pending, []);
  assert.equal(content.worker, undefined);
});

test("summary text drops a repeated leading title instead of duplicating the row title", () => {
  const repeated = ticket(22, "修复图片消息", {
    activity: "idle",
    preview: "修复图片消息: 模型保留换算信息，消息只显示原文。",
  });
  assert.equal(
    boardListSummaryText(boardListContent(repeated, []).summary, repeated.title),
    "模型保留换算信息，消息只显示原文。",
  );

  const onlyTitle = ticket(23, "Paper check", { activity: "idle", preview: "paper check:" });
  assert.equal(
    boardListSummaryText(boardListContent(onlyTitle, []).summary, onlyTitle.title),
    undefined,
  );

  const longerPrefix = ticket(24, "Paper", { activity: "idle", preview: "Paper requirements" });
  assert.equal(
    boardListSummaryText(boardListContent(longerPrefix, []).summary, longerPrefix.title),
    "Paper requirements",
  );
});

test("running work previews the brief rather than an earlier reply", () => {
  const running = ticket(33, "Navigation", {
    activity: "running",
    preview: "Navigation: Keep the reading position across tabs.",
    lastWorker: {
      workerId: WorkerId.from(4),
      title: "Earlier",
      text: "See https://example.com/old",
    },
  });
  const content = boardListContent(running, []);
  assert.equal(content.worker, undefined);
  assert.equal(
    boardListSummaryText(content.summary, running.title),
    "Keep the reading position across tabs.",
  );
});

test("closed rows report closing time while open rows report update time", () => {
  const open = ticket(30, "open", { activity: "running" }, 120);
  const closed = { ...ticket(31, "closed", { closedAt: 95 }, 80) };
  assert.equal(boardListTimestamp(open), 120);
  assert.equal(boardListTimestamp(closed), 95);
});

test("the full-width board drops the split, active selection and session-scoped view state", () => {
  const source = readFileSync(new URL("./board-list.tsx", import.meta.url), "utf8");
  const props = source.slice(
    source.indexOf("export function BoardList"),
    source.indexOf("}) {", source.indexOf("export function BoardList")),
  );
  assert.doesNotMatch(props, /activeTicketId/);
  assert.doesNotMatch(source, /aria-current|useViewState/);
  assert.match(source, /className="sr-only">\{t\("Board"\)\}/);
  assert.match(source, /ticketGroup\(t\("In progress"\), active, \{ active: true \}\)/);
  assert.match(source, /ticketGroup\(t\("To do"\), idle\)/);
  assert.match(source, /ticketGroup\(t\("Recently closed"\), recent, \{ closed: true \}\)/);
  assert.match(source, /aria-label=\{t\("Earlier closed"\)\}/);
  assert.match(source, /t\("Needs attention"\)/);
  assert.match(source, /<QuestionLink key=\{item.id\} open=\{\(\) => openQuestion\(item.id\)\}/);
  assert.match(source, /<QuestionLink open=\{\(\) => openQuestion\(question.id\)\}/);
  assert.match(source, /matchSelection\(match\)/);
});

test("board overview rows use a centered 56rem measure, fluid tracks and wrapped progress", () => {
  const css = readFileSync(new URL("./styles/board-list.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /board-split/);

  assert.match(css, /width: min\(calc\(100% - 2 \* var\(--ev-page-inset\)\), 56rem\)/);

  const rowBase = css.match(/\.board-list \.ticket-row\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(rowBase, /grid-template-columns:\s*minmax\(0, 1fr\) auto/);
  assert.doesNotMatch(rowBase, /border-line|\bborder:\s*1px/);

  const titleRule = css.match(/\.board-list \.ticket-title\s*\{([^}]*)\}/)?.[1] ?? "";
  const previewRule = css.match(/\.board-list \.ticket-preview\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(titleRule, /var\(--ev-reading-size\)/);
  assert.match(previewRule, /var\(--ev-reading-size\)/);
  assert.match(previewRule, /line-clamp-2/);
  assert.match(
    css,
    /\.ticket-preview, \.board-list \.ticket-search-hit\s*\{[^}]*relative[^}]*cursor-text[^}]*select-text/,
  );

  assert.doesNotMatch(css, /\.ticket-age[^{}]*\{[^}]*opacity:\s*0/);

  assert.doesNotMatch(css, /\.ticket-menu[^{}]*\{[^}]*opacity:\s*0/);
  assert.doesNotMatch(css, /\.ticket-grip/);
});

test("board rows keep running task entry and Worker failures without failed-task counts", () => {
  const source = readFileSync(new URL("./board-list.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./styles/board-list.css", import.meta.url), "utf8");
  assert.doesNotMatch(source, /unseenFailedTasks|ticket-failed-tasks|background tasks failed/);
  assert.doesNotMatch(css, /\.ticket-failed-tasks/);
  assert.match(source, /ticket\.activeTasks > 0/);
  assert.match(source, /\{ticket\.activeTasks\}/);
  assert.match(source, /href=\{ticketAddress\(projectId, workerLink\)\}/);
  assert.match(source, /failureSummary\(failure, t\)/);
});

test("checklists render as checklist counts without a completion progress bar", () => {
  const source = readFileSync(new URL("./board-list.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /<progress/);
  assert.match(source, /ticket-checklist/);
  assert.match(source, /t\("Checklist"\)/);
  const item = ticket(41, "checklist", { todoProgress: { total: 3, completed: 1 } });
  assert.deepEqual(boardListContent(item, []).summary, undefined);
});

test("search hits show their source alongside the summary rather than replacing it", () => {
  const source = readFileSync(new URL("./board-list.tsx", import.meta.url), "utf8");
  assert.match(source, /className="ticket-search-hit"/);
  assert.match(source, /MATCH_LABELS\[match\.where\]/);
  const summaryAt = source.indexOf('className="ticket-preview"');
  const matchAt = source.indexOf('className="ticket-search-hit"');
  assert.ok(summaryAt > 0 && matchAt > summaryAt);
});

test("row grid and typography stay scoped to BoardList so TicketDetail keeps its own styles", () => {
  const css = readFileSync(new URL("./styles/board-list.css", import.meta.url), "utf8");
  for (const name of [
    "ticket-row",
    "ticket-open",
    "ticket-title",
    "ticket-summary",
    "ticket-preview",
  ]) {
    assert.doesNotMatch(css, new RegExp(`(?:^|[{}])\\s*\\.${name}\\s*\\{`, "m"));
  }
  assert.match(css, /\.ticket-checklist\s*\{/);
});

test("ticket row menu offers sorting only where there is a zone and never duplicates quotes", () => {
  const source = readFileSync(new URL("./board-list.tsx", import.meta.url), "utf8");
  const start = source.indexOf("function menuGroups");
  const menu = source.slice(start, source.indexOf("function resetOrder", start));
  assert.doesNotMatch(menu, /Copy link|copyText|webLink/);
  assert.doesNotMatch(source, /webLink|copyText/);
  assert.match(menu, /label: pinned \? "Unpin ticket" : "Pin ticket"/);
  assert.match(menu, /label: "Move up"/);
  assert.match(menu, /label: "Move down"/);
  assert.doesNotMatch(source, /Quote in chat|askAbout/);
  assert.match(source, /zone && \(\s*<span className="ticket-tools">\s*<ActionMenu/);
});

test("the ticket link supports opening, dragging to mention and keyboard reordering without a handle", () => {
  const source = readFileSync(new URL("./board-list.tsx", import.meta.url), "utf8");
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
