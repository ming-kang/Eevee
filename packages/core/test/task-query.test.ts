import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
  ConversationId,
  DocumentReader,
  Harness,
  TaskId,
  TaskRecord,
} from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  durableTaskIdOf,
  ShellTaskCountsDoc,
} from "@eevee/agent";
import { BackgroundTaskId, QuestionId, TicketId, WorkerId } from "@eevee/protocol";
import {
  ProjectIndexDoc,
  RouterQuestionDoc,
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  TicketIndexDoc,
  WorkerRunDoc,
} from "../src/docs.ts";
import { routerOpening } from "../src/router-opening.ts";
import {
  handoffTask,
  killTask,
  listProjectTasks,
  listTasks,
  readTaskOutput,
} from "../src/task-ops.ts";

function worker(serial: number): StoredWorker {
  return {
    id: WorkerId.from(serial),
    cwd: "/workspace",
    title: `Work ${serial}`,
    startedAt: 1,
  };
}

function ticket(id: TicketId, workers: StoredWorker[]): StoredTicket {
  return {
    id,
    content: `# ${id}\n`,
    workers,
    createdAt: 1,
    updatedAt: 1,
  };
}

function task(startedAt: number, patch: Partial<BackgroundTaskRecord> = {}): BackgroundTaskRecord {
  return {
    id: BackgroundTaskId.from(1),
    command: "build",
    status: "running",
    startedAt,
    ...patch,
  };
}

function piTask(conversationId: number, record: BackgroundTaskRecord) {
  const active = record.status === "running" || record.status === "queued";
  return {
    id: durableTaskIdOf(record.id),
    conversationId,
    kind: BACKGROUND_SHELL_TASK_NAME,
    version: 1,
    input: {
      command: record.command,
      ...(record.cwd === undefined ? {} : { cwd: record.cwd }),
    },
    background: true,
    abortRequested: false,
    startedAt: record.startedAt,
    ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }),
    state: active
      ? { status: "running", checkpoint: { phase: "run", detached: true } }
      : {
          status: "terminal",
          outcome: {
            status: "completed",
            result: {
              status: record.status,
              ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
              ...(record.error === undefined ? {} : { error: record.error }),
              ...(record.cancelReason === undefined ? {} : { cancelReason: record.cancelReason }),
            },
          },
        },
  };
}

function source(
  tickets: StoredTicket[],
  tasks: Record<number, BackgroundTaskRecord[]>,
  reverseTicketByWorker?: Record<number, TicketId>,
) {
  const byId = new Map(tickets.map((item) => [item.id, item]));
  const reverse = new Map<number, TicketId>();
  for (const item of tickets)
    for (const member of item.workers) reverse.set(WorkerId.number(member.id), item.id);
  for (const [worker, ticketId] of Object.entries(reverseTicketByWorker ?? {}))
    reverse.set(Number(worker), ticketId);
  const reads: string[] = [];
  const reader = {
    async snapshot(doc: { definition: { kind: string } }, arg1: unknown) {
      if (doc === TicketIndexDoc) {
        reads.push("ticket-index");
        return { openIds: tickets.map((item) => item.id), closedIds: [] };
      }
      if (doc === TicketDoc) {
        const ticketId = TicketId.parse(arg1);
        reads.push(`ticket:${ticketId}`);
        const item = byId.get(ticketId);
        return item === undefined ? undefined : { ticket: item };
      }
      return undefined;
    },
    async commit<T>(change: (tx: unknown) => T): Promise<T> {
      reads.push("commit");
      return change({
        async doc(doc: unknown, id: unknown) {
          if (doc === TicketIndexDoc) {
            reads.push("ticket-index-tx");
            return { openIds: tickets.map((item) => item.id), closedIds: [] };
          }
          if (doc === WorkerRunDoc) {
            const convId = Number(id);
            reads.push(`membership:${convId}`);
            return { ticketId: reverse.get(convId) };
          }
          assert.equal(doc, TicketDoc);
          reads.push(`ticket-tx:${String(id)}`);
          return { ticket: byId.get(id as TicketId) };
        },
        async scanTasks(query: {
          kind?: string;
          conversationId?: number;
          status?: string;
          background?: boolean;
        }) {
          const conversationId = query.conversationId;
          reads.push(
            conversationId === undefined
              ? `scan:${query.status ?? "all"}`
              : `scan-conv:${conversationId}`,
          );
          if (query.kind !== BACKGROUND_SHELL_TASK_NAME) return { items: [] };
          const items = Object.entries(tasks)
            .filter(([conv]) => conversationId === undefined || Number(conv) === conversationId)
            .flatMap(([conv, records]) =>
              records
                .map((record) => piTask(Number(conv), record))
                .filter(
                  (item) =>
                    (query.status === undefined || item.state.status === query.status) &&
                    (query.background === undefined || item.background === query.background),
                ),
            );
          return { items };
        },
      });
    },
  } as unknown as DocumentReader & Pick<Harness, "commit">;
  return { reader, reads };
}

const a = TicketId.from(1);
const b = TicketId.from(2);
const history = Array.from({ length: 100 }, (_, i) => ({
  ...worker(1000 + i),
  closedAt: 5,
}));

test("active task limits choose the newest id across live Pi states", async () => {
  const older = piTask(1, task(10));
  const newer = {
    ...piTask(1, task(20, { id: BackgroundTaskId.from(2) })),
    state: { status: "pending", checkpoint: { phase: "queued", detached: true } },
  };
  const reader = {
    commit: (change: (tx: unknown) => unknown) =>
      change({
        scanTasks: ({ status }: { status: string }) => ({
          items: [older, newer].filter((item) => item.state.status === status),
        }),
      }),
  };
  const tasks = await listTasks(
    reader as never,
    { kind: "router" },
    { status: "active", limit: 1 },
    context,
  );
  assert.deepEqual(
    tasks.map((t) => t.id),
    [BackgroundTaskId.from(2)],
  );
});

test("active project queries read only the Router and Workers with live tasks", async () => {
  const service = task(20);
  const { reader, reads } = source(
    [ticket(a, history.slice(0, 50)), ticket(b, [worker(10), ...history.slice(50)])],
    { 10: [service] },
  );
  assert.deepEqual(await listProjectTasks(reader, { status: "active" }, context), [
    { ...service, workerId: WorkerId.from(10), ticketId: b },
  ]);
  assert.ok(!reads.includes("ticket-index"), "ticket index is read inside the task transaction");
  assert.ok(
    !reads.includes(`ticket-tx:${a}`),
    "do not hydrate unrelated Ticket Markdown for active task lists",
  );
  assert.deepEqual(
    reads.filter((entry) => entry.startsWith("scan")),
    ["scan:pending", "scan:running", "scan:waiting", "scan:sleeping"],
  );
  assert.deepEqual(
    reads.filter((entry) => entry.startsWith("membership")),
    ["membership:10"],
  );
  assert.deepEqual(
    reads.filter((entry) => entry === "commit"),
    ["commit"],
  );
  reads.length = 0;
  assert.deepEqual(await listProjectTasks(reader, { status: "active", ticketId: a }, context), []);
  assert.deepEqual(
    reads.filter((entry) => entry.startsWith("scan")),
    ["scan:pending", "scan:running", "scan:waiting", "scan:sleeping"],
  );
});

test("project Tasks cannot attribute a live task to a Ticket with mismatched membership", async () => {
  const other = ticket(a, [worker(10)]);
  const { reader } = source([other, ticket(b, [])], { 10: [task(1)] }, { 10: b });
  await assert.rejects(listProjectTasks(reader, { ticketId: a, status: "active" }, context), {
    code: "ticket_not_found",
  });
});

test("scope precedes sorting and limiting, and unfiltered history includes inactive owners", async () => {
  const { reader, reads } = source(
    [ticket(a, [worker(11), worker(12), worker(13)]), ticket(b, [worker(21)])],
    {
      1: [task(15, { id: BackgroundTaskId.from(101) })],
      11: [task(30, { id: BackgroundTaskId.from(130) })],
      12: [task(5, { id: BackgroundTaskId.from(105) })],
      13: [task(10, { id: BackgroundTaskId.from(110), status: "completed", endedAt: 40 })],
      21: [task(20, { id: BackgroundTaskId.from(120) })],
    },
  );
  const owners = async (options: Parameters<typeof listProjectTasks>[1]) =>
    (await listProjectTasks(reader, options, context)).map((item) =>
      item.workerId === undefined ? "router" : WorkerId.number(item.workerId),
    );
  assert.deepEqual(await owners({ status: "active", ticketId: a }), [12, 11]);
  assert.ok(!reads.includes("membership:13"), "worker without active Pi tasks is skipped");
  assert.deepEqual(await owners({ status: "active", ticketId: a, limit: 1 }), [11]);
  assert.deepEqual(await owners({ status: "active" }), [12, "router", 21, 11]);
  assert.deepEqual(await owners({ status: "active", limit: 2 }), [21, 11]);
  assert.deepEqual(await owners({ ticketId: a }), [12, 11, 13]);
  reads.length = 0;
  assert.deepEqual(await owners(undefined), [12, "router", 21, 11, 13]);
  assert.equal(reads[0], "commit");
  assert.ok(!reads.includes("ticket-index"));
  assert.ok(!reads.some((entry) => entry.startsWith("scan-conv:")));
  assert.deepEqual(reads.filter((entry) => entry.startsWith("membership:")).sort(), [
    "membership:11",
    "membership:12",
    "membership:13",
    "membership:21",
  ]);
});

test("Router opening limits old Workers without hiding active work or reading closed questions", async () => {
  const current = ticket(a, [
    worker(10),
    worker(11),
    ...Array.from({ length: 12 }, (_, i) => worker(100 + i)),
    ...history,
  ]);
  const ticketReads: string[] = [];
  const questionReads: string[] = [];
  const reader = {
    async commit<T>(change: (tx: unknown) => T) {
      return change({ scanTasks: async () => ({ items: [] }) });
    },
    async snapshot(doc: unknown, id: string) {
      if (doc === TicketIndexDoc) {
        return { openIds: [current.id], closedIds: [b], blockedCount: 0 };
      }
      if (doc === TicketDoc) {
        ticketReads.push(id);
        if (id === current.id) return { ticket: current };
        if (id === b) return { ticket: { ...ticket(b, []), closedAt: 50 } };
        return undefined;
      }
      if (doc === LiveDoc)
        return String(id) === "10" ? { run: { taskId: 1, inputs: [], turns: 0 } } : {};
      if (doc === ProjectIndexDoc)
        return { lastQuestion: 1000, pendingQuestionIds: [QuestionId.from(999)] };
      if (doc !== RouterQuestionDoc) return;
      questionReads.push(id);
      return {
        id,
        status: "pending",
        items: [{ question: "Ship?" }],
        createdAt: 1,
        updatedAt: 1,
      };
    },
  } as unknown as DocumentReader & Pick<Harness, "commit">;
  const opening = await routerOpening(reader, context);
  assert.deepEqual(ticketReads, [current.id, b]);
  assert.deepEqual(questionReads, ["q-999"]);
  assert.match(opening, /q-999: Ship\?/);
  assert.match(opening, new RegExp(`- ${current.id} \\(open, running\\)`));
  assert.match(opening, /Worker w-10 \(running\)/);
  assert.match(opening, /Worker w-105 /);
  assert.doesNotMatch(opening, /Worker w-106 |Worker w-1094 |Worker w-1095 /);
  assert.match(opening, /Recently closed Tickets:/);
  assert.match(opening, /- t-2 \[closed\]/);
});

test("task operations require an exact board-visible ID of a shell Pi task owned by that conversation", async () => {
  const owner = { kind: "worker" as const, ticketId: a, workerId: WorkerId.from(10) };
  const id10 = BackgroundTaskId.from(10);
  const durable10 = durableTaskIdOf(id10);
  const shellTask: TaskRecord<JsonValue, JsonValue, unknown> = {
    id: durable10,
    conversationId: 10 as ConversationId,
    kind: "eevee.background-shell",
    version: 1,
    input: { command: "build", shell: "bash" },
    background: true,
    abortRequested: false,
    state: { status: "running", checkpoint: { phase: "run", detached: true } },
  };
  const piTasks = new Map<number, TaskRecord<JsonValue, JsonValue, unknown>>([[10, shellTask]]);
  const boardTasks = [task(20, { id: id10 })];
  const { reader, reads } = source([ticket(a, [worker(10)])], { 10: boardTasks });
  const touched: number[] = [];
  const getTask: Harness["getTask"] = async <R>(id: TaskId<R>) =>
    piTasks.get(id) as TaskRecord<JsonValue, JsonValue, R> | undefined;
  const session = Object.assign(reader, {
    getTask,
    observeCommits: () => ({ detach: () => {} }),
    abortTask: async (id: TaskId) => {
      touched.push(id);
      return "marked" as const;
    },
    waitForTask: async (id: TaskId) => {
      touched.push(id);
      return { status: "terminal", outcome: { status: "aborted" } };
    },
  });
  await assert.rejects(
    readTaskOutput(session as never, owner, BackgroundTaskId.from(1), undefined, context),
    {
      code: "task_not_found",
    },
  );
  await assert.rejects(killTask(session as never, owner, BackgroundTaskId.from(1), context), {
    code: "task_not_found",
  });
  assert.deepEqual(touched, []);
  assert.ok(!reads.includes("10:task-10"), "missing task must not load unrelated task documents");

  piTasks.delete(10);
  await assert.rejects(readTaskOutput(session as never, owner, id10, undefined, context), {
    code: "task_not_found",
  });
  await assert.rejects(killTask(session as never, owner, id10, context), {
    code: "task_not_found",
  });

  for (const invalid of [
    { ...shellTask, id: durableTaskIdOf(BackgroundTaskId.from(11)) },
    { ...shellTask, conversationId: 11 as ConversationId },
    { ...shellTask, kind: "pi.live.run" },
    { ...shellTask, background: false },
  ]) {
    piTasks.set(10, invalid);
    await assert.rejects(readTaskOutput(session as never, owner, id10, undefined, context), {
      code: "task_not_found",
    });
    await assert.rejects(killTask(session as never, owner, id10, context), {
      code: "task_not_found",
    });
  }
  assert.deepEqual(touched, []);
});

test("project active listing ignores attached Shell tasks even while they run", async () => {
  const reader = {
    async snapshot(doc: unknown, arg1: unknown) {
      if (doc === TicketIndexDoc) return { openIds: [a], closedIds: [] };
      if (doc === TicketDoc && String(arg1) === String(a))
        return { ticket: ticket(a, [worker(10)]) };
      return undefined;
    },
    async commit<T>(change: (tx: unknown) => T): Promise<T> {
      return change({
        async doc(doc: unknown, arg1: unknown) {
          if (doc === TicketIndexDoc) return { openIds: [a], closedIds: [] };
          if (doc === TicketDoc && String(arg1) === String(a))
            return { ticket: ticket(a, [worker(10)]) };
          return undefined;
        },
        async scanTasks(query: { kind?: string }) {
          if (query.kind !== BACKGROUND_SHELL_TASK_NAME) return { items: [] };
          const base = {
            conversationId: 10 as ConversationId,
            kind: BACKGROUND_SHELL_TASK_NAME,
            version: 1,
            abortRequested: false,
            startedAt: 5,
          };
          return {
            items: [
              {
                ...base,
                id: 77 as TaskId,
                input: { command: "sleep 60", shell: "bash" },
                background: false,
                state: { status: "running", checkpoint: { phase: "run", detached: true } },
              },
              {
                ...base,
                id: 78 as TaskId,
                input: {
                  command: "sleep 60",
                  shell: "bash",
                  caller: { toolTaskId: 3, key: "i1", mode: "model" },
                },
                background: true,
                state: {
                  status: "running",
                  checkpoint: { phase: "run", detached: false },
                },
              },
            ],
          };
        },
      });
    },
  } as unknown as DocumentReader & Pick<Harness, "commit">;
  assert.deepEqual(await listProjectTasks(reader, { status: "active" }, context), []);
  assert.deepEqual(await listProjectTasks(reader, { status: "active", ticketId: a }, context), []);
});

test("handoffTask validates owner and running Shell task before handing off", async () => {
  const owner = { kind: "worker" as const, ticketId: a, workerId: WorkerId.from(10) };
  const id = BackgroundTaskId.from(55);
  const base = {
    id: durableTaskIdOf(id),
    conversationId: 10 as ConversationId,
    kind: BACKGROUND_SHELL_TASK_NAME,
    version: 1,
    input: { command: "sleep 60", shell: "bash" },
    background: false,
    abortRequested: false,
    startedAt: 5,
    state: { status: "running", checkpoint: { phase: "run", detached: true } },
  } as TaskRecord<JsonValue, JsonValue, unknown>;
  let current: TaskRecord<JsonValue, JsonValue, unknown> | undefined = base;
  const { reader } = source([ticket(a, [worker(10)])], {});
  const harness = Object.assign(reader, {
    getTask: async () => current,
  });

  current = undefined;
  await assert.rejects(handoffTask(harness as never, owner, id, context), {
    code: "task_not_found",
  });

  current = { ...base, conversationId: 999 as ConversationId };
  await assert.rejects(handoffTask(harness as never, owner, id, context), {
    code: "task_not_found",
  });

  current = { ...base, kind: "pi.live.run" };
  await assert.rejects(handoffTask(harness as never, owner, id, context), {
    code: "task_not_found",
  });

  const active = {
    ...base,
    background: true,
    input: {
      command: "echo done",
      shell: "bash",
      caller: { toolTaskId: 9, mode: "model", key: "test" },
    },
    state: { status: "running", checkpoint: { phase: "run", detached: false } },
  } as const;
  current = {
    ...active,
    state: {
      status: "terminal",
      outcome: { status: "completed", result: { status: "completed", exitCode: 0 } },
    },
  } as TaskRecord<JsonValue, JsonValue, unknown>;
  await assert.rejects(handoffTask(harness as never, owner, id, context), {
    code: "task_not_running",
  });
  let reads = 0;
  harness.getTask = async () => (reads++ === 0 ? active : current);
  await assert.rejects(
    handoffTask(harness as never, owner, id, context),
    {
      code: "task_not_running",
    },
    "inline completion concurrent with handoff is not an unknown task",
  );
});

test("project listing honors handoff evidence for result-less terminal tasks and skips deleted Tickets", async () => {
  const faultedHandoff = {
    id: durableTaskIdOf(BackgroundTaskId.from(501)),
    conversationId: 10 as ConversationId,
    kind: BACKGROUND_SHELL_TASK_NAME,
    version: 1,
    input: {
      command: "handoff fault",
      shell: "bash",
      caller: { toolTaskId: 5 as TaskId, mode: "model", key: "k1" },
    },
    background: true,
    abortRequested: false,
    startedAt: 20,
    endedAt: 30,
    state: { status: "terminal", outcome: { status: "faulted", error: { message: "boom-h" } } },
  };
  const faultedAttached = {
    ...faultedHandoff,
    id: durableTaskIdOf(BackgroundTaskId.from(502)),
    conversationId: 11 as ConversationId,
    input: {
      command: "attached fault",
      shell: "bash",
      caller: { toolTaskId: 6 as TaskId, mode: "model", key: "k2" },
    },
    startedAt: 21,
  };
  const deletedOwnerTask = {
    ...faultedHandoff,
    id: durableTaskIdOf(BackgroundTaskId.from(503)),
    conversationId: 12 as ConversationId,
    input: {
      command: "deleted ticket async",
      shell: "bash",
      caller: { mode: "async", toolTaskId: 7 as TaskId },
    },
  };
  const c = TicketId.from(3);
  const allTasks = [faultedHandoff, faultedAttached, deletedOwnerTask];
  const countsReads: number[] = [];
  const reader = {
    async commit<T>(change: (tx: unknown) => T): Promise<T> {
      return change({
        async doc(doc: unknown, key: unknown) {
          if (doc === TicketIndexDoc) return { openIds: [a, b], closedIds: [] };
          if (doc === WorkerRunDoc) {
            const conv = Number(key);
            return { ticketId: conv === 10 ? b : conv === 11 ? a : c };
          }
          if (doc === TicketDoc) {
            if (key === b) return { ticket: ticket(b, [worker(10)]) };
            if (key === a) return { ticket: ticket(a, [worker(11)]) };
            return { ticket: undefined };
          }
          assert.equal(doc, ShellTaskCountsDoc);
          countsReads.push(Number(key));
          return {
            activeTaskIds: [],
            failedTasks: Number(key) === 10 ? 1 : 0,
            faultedHandoffs:
              Number(key) === 10 ? [durableTaskIdOf(BackgroundTaskId.from(501))] : [],
          };
        },
        async scanTasks(query: { kind?: string; status?: string }) {
          if (query.kind !== BACKGROUND_SHELL_TASK_NAME) return { items: [] };
          const status = query.status;
          const items = allTasks.filter((item) =>
            status === undefined ? true : item.state.status === status,
          );
          return { items };
        },
      });
    },
  };
  const all = await listProjectTasks(reader as never, { status: "all" }, context);
  assert.deepEqual(
    all.map((item) => item.id),
    [BackgroundTaskId.from(501)],
  );
  assert.equal(all[0]?.status, "failed");
  assert.equal(all[0]?.ticketId, b);
  assert.deepEqual(await listProjectTasks(reader as never, { status: "active" }, context), []);
  assert.deepEqual(
    countsReads,
    [10, 11],
    "handoff evidence doc is read once per task-bearing owner",
  );
});
