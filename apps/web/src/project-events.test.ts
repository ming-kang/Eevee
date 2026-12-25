import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  type ProjectChange,
  type ProjectHistoryPage,
  type ProjectState,
  QuestionId,
  type ResolveProjectFileResponse,
  type RouterQuestion,
  summarizeTicket,
  type Ticket,
  TicketId,
  type TicketSummary,
  WorkerId,
} from "@eevee/protocol";
import {
  EMPTY_PROJECT_HISTORY_STATE,
  eventTime,
  foldProjectFrame,
  foldProjectHistoryFrame,
  mergeFetchedQuestion,
  mergeFetchedTicket,
  mergeProjectHistoryPage,
  RECENT_TASK_MS,
  recentTasks,
  relativeTime,
  stripSummary,
  taskListStale,
  ticketMentionsStale,
  ticketStale,
} from "./project-events-core.ts";
import { resolveSource } from "./source-resolver.ts";
import { projectA } from "./test-projects.ts";
import { ticketUsageStale } from "./ticket-usage-core.ts";
import {
  appendTaskOutput,
  isActiveTask,
  isFailedTask,
  isOutputFinished,
  lastOutputLine,
  orderTasks,
  replaceTaskList,
  splitOutputLinks,
  taskElapsed,
  updateTaskList,
} from "./worker-tasks-core.ts";

const TICKET = TicketId.from(1);
const OTHER_TICKET = TicketId.from(2);
const baseTicket: TicketSummary = {
  id: TICKET,
  title: "Fix login",
  todoProgress: { total: 0, completed: 0 },
  activeTasks: 0,
  failedTasks: 0,
  createdAt: 1,
  updatedAt: 1,
};
const base: ProjectState = {
  projectId: projectA,
  seq: 4,
  router: { activity: "idle" },
  counts: {
    runningTickets: 1,
    totalTickets: 1,
    pendingQuestions: 0,
    totalQuestions: 0,
    openTickets: 1,
  },
  tickets: [baseTicket],
  questions: [],
};

const emptyChange = (
  previousSeq: number,
  seq: number,
  partial: Partial<ProjectChange> = {},
): ProjectChange => ({
  previousSeq,
  seq,
  tickets: [],
  removedTicketIds: [],
  questions: [],
  routerTasks: false,
  ...partial,
});

test("folds snapshots and contiguous project changes, skips stale patches, and reports gaps", () => {
  const snap = foldProjectFrame(undefined, { type: "snapshot", seq: 4, state: base });
  assert.equal(snap.state, base);
  assert.deepEqual(snap.signal, { type: "snapshot", state: base });

  const updatedTicket: TicketSummary = {
    ...baseTicket,
    title: "New login",
    lastWorker: { workerId: WorkerId.from(22), title: "Login", text: "No access" },
    activeTasks: 1,
    updatedAt: 5000,
  };
  const change = emptyChange(4, 7, {
    tickets: [updatedTicket],
    router: { activity: "running" },
  });
  const step = foldProjectFrame(base, { type: "change", change });
  assert.equal(step.gap, undefined);
  assert.equal(step.state?.seq, 7);
  assert.equal(step.state?.tickets[0]?.updatedAt, 5000);
  assert.equal(step.state?.tickets[0]?.title, "New login");
  assert.equal(step.state?.tickets[0]?.lastWorker?.text, "No access");
  assert.equal(step.state?.router.activity, "running");
  assert.deepEqual(step.signal, { type: "change", change });

  const duplicate = foldProjectFrame(step.state, { type: "change", change });
  assert.equal(duplicate.state, step.state);
  assert.equal(duplicate.signal, undefined);
  assert.equal(duplicate.gap, undefined);

  const older = foldProjectFrame(step.state, {
    type: "change",
    change: emptyChange(1, 3, { tickets: [baseTicket] }),
  });
  assert.equal(older.state, step.state);
  assert.equal(older.signal, undefined);
  assert.equal(older.gap, undefined);

  for (const invalid of [
    emptyChange(8, 9),
    emptyChange(5, 9),
    emptyChange(7, 7),
    emptyChange(7, 6),
  ]) {
    const resync = foldProjectFrame(step.state, { type: "change", change: invalid });
    assert.equal(resync.state, step.state);
    assert.equal(resync.signal, undefined);
    assert.equal(resync.gap, true);
  }

  const beforeSnapshot = foldProjectFrame(undefined, {
    type: "change",
    change: emptyChange(0, 1),
  });
  assert.equal(beforeSnapshot.state, undefined);
  assert.equal(beforeSnapshot.signal, undefined);
  assert.equal(beforeSnapshot.gap, true);

  const removed = foldProjectFrame(step.state, {
    type: "change",
    change: emptyChange(7, 8, { removedTicketIds: [TICKET] }),
  });
  assert.equal(removed.state?.seq, 8);
  assert.deepEqual(removed.state?.tickets, []);

  assert.deepEqual(foldProjectFrame(step.state, { type: "reset", reason: "gap" }), {
    state: step.state,
  });
});

test("ticket mentions refresh on Router summary updates and snapshots only on the newest page", () => {
  for (const signal of [
    { type: "change", change: emptyChange(4, 5, { router: { activity: "running" } }) },
    {
      type: "change",
      change: emptyChange(5, 6, { router: { activity: "idle", lastReplyAt: 6000 } }),
    },
    { type: "snapshot", state: base },
  ] as const) {
    assert.equal(ticketMentionsStale(signal), true);
    assert.equal(ticketMentionsStale(signal, 20), false);
  }
});

test("non-Router project changes do not invalidate ticket mentions", () => {
  for (const change of [
    emptyChange(4, 5, { tickets: [baseTicket] }),
    emptyChange(4, 5, { removedTicketIds: [TICKET] }),
    emptyChange(4, 5, { routerTasks: true }),
  ]) {
    assert.equal(ticketMentionsStale({ type: "change", change }), false);
  }
});

test("task and usage invalidation follow specific ProjectChange fields", () => {
  const snapshot = { type: "snapshot", state: base } as const;
  const ticketUpsert = {
    type: "change",
    change: emptyChange(4, 5, { tickets: [{ ...baseTicket, activeTasks: 1 }] }),
  } as const;
  const otherTicketUpsert = {
    type: "change",
    change: emptyChange(4, 5, { tickets: [{ ...baseTicket, id: OTHER_TICKET }] }),
  } as const;
  const routerTasksChange = {
    type: "change",
    change: emptyChange(4, 5, { routerTasks: true }),
  } as const;
  const deletedTicket = {
    type: "change",
    change: emptyChange(4, 5, { removedTicketIds: [TICKET] }),
  } as const;
  const routerActivity = {
    type: "change",
    change: emptyChange(4, 5, { router: { activity: "running" } }),
  } as const;

  const routerOwner = { kind: "router" } as const;
  const workerOwner = { kind: "ticket", ticketId: TICKET, workerId: WorkerId.from(11) } as const;

  assert.equal(taskListStale(snapshot, routerOwner), true);
  assert.equal(taskListStale(routerTasksChange, routerOwner), true);
  assert.equal(taskListStale(ticketUpsert, routerOwner), false);
  assert.equal(taskListStale(routerActivity, routerOwner), false);

  assert.equal(taskListStale(snapshot, workerOwner), true);
  assert.equal(taskListStale(ticketUpsert, workerOwner), true);
  assert.equal(taskListStale(otherTicketUpsert, workerOwner), false);
  assert.equal(taskListStale(routerTasksChange, workerOwner), false);

  assert.equal(ticketStale(snapshot, TICKET), true);
  assert.equal(ticketStale(ticketUpsert, TICKET), true);
  assert.equal(ticketStale(otherTicketUpsert, TICKET), false);
  assert.equal(ticketStale(routerTasksChange, TICKET), false);

  const running = new Map<TicketId, number>();
  assert.equal(ticketUsageStale(snapshot, running), true);
  assert.equal(ticketUsageStale(deletedTicket, running), true);
  assert.equal(ticketUsageStale(ticketUpsert, running), false);
  assert.equal(ticketUsageStale(routerTasksChange, running), false);
  assert.equal(ticketUsageStale(routerActivity, running), false);
});

test("Ticket usage is read again whenever a Ticket stops running", () => {
  const running = new Map<TicketId, number>();
  const change = (activity?: "running" | "idle") => ({
    type: "change" as const,
    change: emptyChange(4, 5, {
      tickets: [{ ...baseTicket, ...(activity ? { activity } : {}) }],
    }),
  });
  assert.equal(ticketUsageStale(change("running"), running), true);
  assert.equal(ticketUsageStale(change("running"), running), false);
  assert.equal(ticketUsageStale(change("idle"), running), true);
  assert.equal(ticketUsageStale(change("idle"), running), false);
  assert.equal(ticketUsageStale(change(), running), false);
  assert.equal(ticketUsageStale(change("running"), running), false);
  assert.equal(ticketUsageStale(change(), running), true);
});

test("recent task strip filters and summarizes authoritative task records", () => {
  const active = [
    { id: BackgroundTaskId.from(1), command: "git fetch", status: "running", startedAt: 1000 },
  ] as const;
  const finished = [
    {
      id: BackgroundTaskId.from(1),
      command: "git fetch",
      status: "completed",
      startedAt: 1000,
      endedAt: 3000,
      exitCode: 0,
    },
  ] as const;
  assert.deepEqual(recentTasks(finished, 3000), finished);
  assert.deepEqual(recentTasks(finished, 3000 + RECENT_TASK_MS), []);
  assert.deepEqual(recentTasks(active, 3000 + RECENT_TASK_MS), active);
  const running = {
    id: BackgroundTaskId.from(2),
    command: "sleep 9",
    status: "running",
    startedAt: 1,
  } as const;
  const failed = {
    id: BackgroundTaskId.from(3),
    command: "npm test",
    status: "failed",
    startedAt: 2,
    endedAt: 4,
  } as const;
  const done = {
    id: BackgroundTaskId.from(4),
    command: "ls",
    status: "completed",
    startedAt: 3,
    endedAt: 5,
  } as const;
  assert.deepEqual(
    recentTasks([done, running, failed], 1000).map(({ id }) => id),
    ["task-2", "task-3", "task-4"],
  );
  assert.deepEqual(stripSummary([running, failed]), { label: "{count} failed", count: 1 });
  assert.deepEqual(stripSummary([running, done]), { label: "{count} running", count: 1 });
  assert.deepEqual(stripSummary([done]), { label: "{count} finished", count: 1 });
});

test("times read as ages for a week, then as dates that name other years", () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const age = (at: number, locale = "en") => relativeTime(at, now, locale);
  assert.equal(age(now - 5000), "now");
  assert.equal(age(now - 5000, "zh-CN"), "刚刚");
  assert.equal(age(now - 5 * 3_600_000), "5 hr. ago");
  assert.equal(age(now - 26 * 3_600_000), "yesterday");
  assert.equal(age(new Date(2026, 10, 2).getTime()), "Nov 2");
  assert.equal(age(new Date(2025, 10, 2).getTime()), "Nov 2, 2025");
});

test("event times show the clock, with the date once the day has passed", () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  assert.equal(eventTime(new Date(2026, 11, 12, 9, 5).getTime(), now, "zh-CN"), "09:05");
  assert.equal(eventTime(new Date(2026, 11, 11, 23, 5).getTime(), now, "zh-CN"), "12月11日 23:05");
});

test("worker tasks: timers, bounded tail, failed-first ordering, and refresh never un-ends", () => {
  const task = {
    id: BackgroundTaskId.from(6),
    command: "echo ok",
    startedAt: 1000,
    status: "running",
  } as const;
  assert.equal(isActiveTask(task), true);
  assert.equal(isActiveTask({ ...task, status: "cancelled" }), false);
  assert.equal(taskElapsed(task, 65_000), "01:04");
  assert.equal(taskElapsed({ ...task, status: "completed", endedAt: 1_300 }, 65_000), "00:00");
  assert.equal(appendTaskOutput("abcdef", "gh", 4), "efgh");
  const make = (
    command: string,
    status: BackgroundTaskRecord["status"],
    startedAt: number,
  ): BackgroundTaskRecord => ({
    id: BackgroundTaskId.from(startedAt + 1),
    command,
    status,
    startedAt,
  });
  assert.deepEqual(
    orderTasks([
      make("done", "completed", 1),
      make("running", "running", 2),
      make("timeout", "timed_out", 0),
    ]).map(({ command }) => command),
    ["timeout", "running", "done"],
  );
  assert.equal(isFailedTask({ status: "interrupted" }), true);
  const ended = {
    id: BackgroundTaskId.from(5),
    command: "x",
    status: "completed",
    startedAt: 1,
    endedAt: 2,
  } as const;
  const stale = {
    id: BackgroundTaskId.from(5),
    command: "x",
    status: "running",
    startedAt: 1,
  } as const;
  assert.deepEqual(replaceTaskList([ended], [stale]), [ended]);
  assert.deepEqual(replaceTaskList([ended], []), []);
  assert.deepEqual(updateTaskList([ended], stale), [ended]);
  const running = {
    id: BackgroundTaskId.from(5),
    command: "x",
    status: "running",
    startedAt: 1,
  } as const;
  assert.deepEqual(updateTaskList([running], ended), [ended]);
});

test("an evicted task-1 update cannot change task-10", () => {
  const visible = {
    id: BackgroundTaskId.from(10),
    command: "sleep",
    status: "running" as const,
    startedAt: 1,
  };
  const tasks = [visible];
  assert.equal(
    updateTaskList(tasks, { ...visible, id: BackgroundTaskId.from(1), status: "cancelled" }),
    tasks,
  );
});

test("task output resumes after the Engine shuts down but stops when the task ends", () => {
  assert.equal(isOutputFinished({ reason: "closed" }), false);
  assert.equal(isOutputFinished({ reason: "completed" }), true);
  assert.equal(isOutputFinished({ reason: "terminal" }), true);
  assert.equal(isOutputFinished({ reason: "failed" }), true);
});

test("running task rows show the last non-empty output line", () => {
  assert.equal(lastOutputLine("line-one\nlast-line\n\n"), "last-line");
  assert.equal(lastOutputLine("building\r 40%\r 80%  "), "80%");
  assert.equal(lastOutputLine("x".repeat(300)).startsWith("…"), true);
});

test("project history merging never overwrites live patches, never resurrects deleted tickets, and resets on snapshot", () => {
  const deletedId = TicketId.from(3);
  const oldTicket: TicketSummary = {
    ...baseTicket,
    id: OTHER_TICKET,
    title: "Old ticket v1",
    closedAt: 50,
    updatedAt: 50,
  };
  const deletedTicket: TicketSummary = {
    ...baseTicket,
    id: deletedId,
    title: "Deleted ticket",
    closedAt: 40,
    updatedAt: 40,
  };
  const initialSnapshot: ProjectState = {
    ...base,
    seq: 10,
    history: { tickets: 200 },
  };
  let model = foldProjectHistoryFrame(EMPTY_PROJECT_HISTORY_STATE, {
    type: "snapshot",
    seq: 10,
    state: initialSnapshot,
  }).current;
  assert.deepEqual(model.state?.history, { tickets: 200 });

  model = foldProjectHistoryFrame(model, {
    type: "change",
    change: emptyChange(10, 11, {
      tickets: [{ ...baseTicket, title: "Live updated login", updatedAt: 5 }],
      removedTicketIds: [deletedId],
    }),
  }).current;

  const ticketPage: ProjectHistoryPage = {
    tickets: [
      { ...baseTicket, title: "Stale history login", updatedAt: 1 },
      deletedTicket,
      oldTicket,
    ],
    history: { tickets: 150 },
  };
  model = mergeProjectHistoryPage(model, { tickets: 200 }, ticketPage);
  assert.deepEqual(
    model.state?.tickets.map((ticket) => [ticket.id, ticket.title]),
    [
      [TICKET, "Live updated login"],
      [OTHER_TICKET, "Old ticket v1"],
    ],
  );
  assert.deepEqual(model.state?.history, { tickets: 150 });

  const { closedAt: _, ...reopenedBase } = oldTicket;
  const reopenedTicket = { ...reopenedBase, title: "Old ticket reopened" };
  model = foldProjectHistoryFrame(model, {
    type: "change",
    change: emptyChange(11, 12, {
      tickets: [reopenedTicket],
    }),
  }).current;
  assert.equal(
    model.state?.tickets.find((ticket) => ticket.id === OTHER_TICKET)?.title,
    "Old ticket reopened",
  );

  assert.equal(mergeProjectHistoryPage(model, { tickets: 200 }, ticketPage), model);
  model = mergeProjectHistoryPage(model, { tickets: 150 }, { tickets: [] });
  assert.equal(model.state?.history, undefined);

  assert.equal(mergeFetchedTicket(model, deletedTicket), model);

  const resyncSnapshot: ProjectState = {
    ...base,
    seq: 20,
    history: { tickets: 900 },
  };
  const reset = foldProjectHistoryFrame(model, {
    type: "snapshot",
    seq: 20,
    state: resyncSnapshot,
  }).current;
  assert.deepEqual(reset.state?.history, { tickets: 900 });
  assert.equal(reset.deletedTicketIds.size, 0);
  assert.deepEqual(
    reset.state?.tickets.map((ticket) => ticket.id),
    [TICKET],
  );
});

test("a fetched older question joins the list without replacing a newer row", () => {
  const pending: RouterQuestion = {
    id: QuestionId.from(1),
    status: "pending",
    items: [{ question: "Ship it?" }],
    createdAt: 100,
    updatedAt: 100,
  };
  const answered: RouterQuestion = {
    ...pending,
    status: "answered",
    answers: ["Yes"],
    updatedAt: 200,
  };
  const start = foldProjectHistoryFrame(EMPTY_PROJECT_HISTORY_STATE, {
    type: "snapshot",
    seq: 4,
    state: base,
  }).current;
  assert.deepEqual(mergeFetchedQuestion(start, pending).state?.questions, [pending]);
  const changed = foldProjectHistoryFrame(start, {
    type: "change",
    change: emptyChange(4, 5, { questions: [answered] }),
  }).current;
  assert.equal(mergeFetchedQuestion(changed, pending), changed);
});

test("a link to a folder opens the folder, and a heading survives resolving the file", async () => {
  const context = {
    tickets: [],
    resolveWorker: async () => assert.fail(),
    resolveFile: async ({ path }: { path: string }): Promise<ResolveProjectFileResponse> =>
      path === "docs"
        ? { directory: { workspace: 1, path } }
        : {
            file: {
              workspace: 0,
              path,
              name: path,
              dir: "",
              label: path,
              mimeType: "text/markdown",
              size: 1,
            },
          },
  };
  assert.deepEqual(await resolveSource({ kind: "file", path: "docs" }, context), {
    kind: "directory",
    workspace: 1,
    path: "docs",
  });
  const target = await resolveSource({ kind: "file", path: "a.md", heading: "setup" }, context);
  assert.ok(target.kind === "file" && target.focus.heading === "setup");
});

test("message citations never follow a Worker to another Ticket", async () => {
  const workerId = WorkerId.from(42);
  const context = {
    tickets: [baseTicket],
    resolveFile: async () => assert.fail(),
    resolveWorker: async (id: WorkerId) => {
      assert.equal(id, workerId);
      return { ticketId: OTHER_TICKET };
    },
  };
  assert.deepEqual(
    await resolveSource(
      { kind: "message", ticketId: TICKET, conversationId: 42, key: "1:2" },
      context,
    ),
    { kind: "unavailable" },
  );
  assert.deepEqual(
    await resolveSource(
      { kind: "message", ticketId: TICKET, conversationId: 42, key: "1:2" },
      { ...context, resolveWorker: async () => ({ ticketId: TICKET }) },
    ),
    {
      kind: "board",
      selection: {
        id: TICKET,
        tab: "workers",
        workerId,
        entryId: 1,
      },
    },
  );
});

test("fetched old tickets merge via summarizeTicket and resolveSource falls back to resolveTicket", async () => {
  const fullOldTicket: Ticket = {
    id: OTHER_TICKET,
    content: "# Archived fix\nDetails",
    closedAt: 15,
    workers: [],
    activeTasks: 0,
    failedTasks: 0,
    createdAt: 10,
    updatedAt: 20,
  };
  let model = foldProjectHistoryFrame(EMPTY_PROJECT_HISTORY_STATE, {
    type: "snapshot",
    seq: 4,
    state: base,
  }).current;
  const summary = summarizeTicket(fullOldTicket);
  model = mergeFetchedTicket(model, summary);
  assert.equal(
    model.state?.tickets.find((item) => item.id === OTHER_TICKET)?.title,
    "Archived fix",
  );
  assert.equal(mergeFetchedTicket(model, { ...summary, title: "Older" }), model);

  const resolved = await resolveSource(
    { kind: "ticket", ticketId: OTHER_TICKET, title: "Archived fix" },
    {
      tickets: [baseTicket],
      resolveTicket: async (id) => (id === OTHER_TICKET ? summary : undefined),
      resolveWorker: async () => assert.fail(),
      resolveFile: async () => {
        throw new Error("unused");
      },
    },
  );
  assert.deepEqual(resolved, {
    kind: "board",
    selection: { id: OTHER_TICKET },
  });

  const missing = await resolveSource(
    { kind: "ticket", ticketId: TicketId.from(4), title: "Missing" },
    {
      tickets: [baseTicket],
      resolveTicket: async () => undefined,
      resolveWorker: async () => assert.fail(),
      resolveFile: async () => {
        throw new Error("unused");
      },
    },
  );
  assert.deepEqual(missing, { kind: "unavailable" });
});

test("addresses in task output become links without the punctuation around them", () => {
  assert.deepEqual(splitOutputLinks("Local: http://localhost:5173/ (or http://0.0.0.0:80/a)."), [
    { text: "Local: " },
    { text: "http://localhost:5173/", href: "http://localhost:5173/" },
    { text: " (or " },
    { text: "http://0.0.0.0:80/a", href: "http://localhost:80/a" },
    { text: ")." },
  ]);
  assert.deepEqual(splitOutputLinks("nothing here, http:// either"), [
    { text: "nothing here, http:// either" },
  ]);
  assert.deepEqual(splitOutputLinks(""), []);
});
