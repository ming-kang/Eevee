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
import {
  type BackgroundTaskRecord,
  durableTaskIdOf,
  TASK_RECORD_DOC_KIND,
  TaskManager,
} from "@eevee/agent";
import { BackgroundTaskId, QuestionId, TicketId, WorkerId } from "@eevee/protocol";
import {
  ProjectIndexDoc,
  RouterQuestionDoc,
  type StoredTicket,
  type StoredWorker,
  TicketDoc,
  TicketIndexDoc,
  WorkQueueDoc,
} from "../src/docs.ts";
import { routerOpening } from "../src/router-opening.ts";
import { killTask, listProjectTasks, readTaskOutput } from "../src/task-ops.ts";

function worker(serial: number, activeTasks = 0): StoredWorker {
  return {
    id: WorkerId.from(serial),
    round: 1,
    activeTasks,
    cwd: "/workspace",
    title: `Work ${serial}`,
    status: "replied",
    startedAt: 1,
  };
}

function ticket(id: TicketId, workers: StoredWorker[]): StoredTicket {
  return {
    id,
    title: id,
    body: "",
    todos: [],
    specVersion: 1,
    round: 1,
    acceptances: [],
    status: "open",
    workers,
    activeTasks: workers.reduce((sum, item) => sum + item.activeTasks, 0),
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    lastTodo: 0,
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

function source(tickets: StoredTicket[], tasks: Record<number, BackgroundTaskRecord[]>) {
  const byId = new Map(tickets.map((item) => [item.id, item]));
  const reads: string[] = [];
  const reader = {
    async snapshot(doc: { definition: { kind: string } }, arg1: unknown, arg2: unknown) {
      if (doc === WorkQueueDoc) {
        reads.push("work-queue");
        return {
          taskTicketIds: tickets.filter((item) => item.activeTasks > 0).map((item) => item.id),
        };
      }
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
      const { kind } = doc.definition;
      const owner = arg1 as number;
      if (kind === TASK_RECORD_DOC_KIND) {
        const id = arg2 as string;
        reads.push(`${owner}:${id}`);
        return tasks[owner]?.find((task) => task.id === id);
      }
      reads.push(`board:${owner}`);
      return { order: tasks[owner]?.map((task) => task.id) ?? [] };
    },
  } as unknown as DocumentReader;
  return { reader, reads };
}

const a = TicketId.from(1);
const b = TicketId.from(2);
const history = Array.from({ length: 100 }, (_, i) => ({
  ...worker(1000 + i),
  status: "reported" as const,
}));

test("active project queries read only the Router and Workers with live tasks, including services after delivery", async () => {
  const service = task(20, { detached: true });
  const { reader, reads } = source(
    [ticket(a, history.slice(0, 50)), ticket(b, [worker(10, 1), ...history.slice(50)])],
    { 10: [service] },
  );
  assert.deepEqual(await listProjectTasks(reader, { status: "active" }, context), [
    { ...service, workerId: WorkerId.from(10), ticketId: b },
  ]);
  assert.deepEqual(reads, ["work-queue", `ticket:${b}`, "board:1", "board:10", "10:task-1"]);
  reads.length = 0;
  assert.deepEqual(await listProjectTasks(reader, { status: "active", ticketId: a }, context), []);
  assert.deepEqual(reads, [`ticket:${a}`]);
});

test("scope precedes sorting and limiting, and unfiltered history includes inactive owners", async () => {
  const { reader, reads } = source(
    [ticket(a, [worker(11, 1), worker(12, 1), worker(13)]), ticket(b, [worker(21, 1)])],
    {
      1: [task(15)],
      11: [task(30)],
      12: [task(5, { detached: true })],
      13: [task(10, { status: "completed", endedAt: 40 })],
      21: [task(20)],
    },
  );
  const owners = async (options: Parameters<typeof listProjectTasks>[1]) =>
    (await listProjectTasks(reader, options, context)).map((item) =>
      item.workerId === undefined ? "router" : WorkerId.number(item.workerId),
    );
  assert.deepEqual(await owners({ status: "active", ticketId: a }), [12, 11]);
  assert.deepEqual(reads, [`ticket:${a}`, "board:11", "board:12", "11:task-1", "12:task-1"]);
  assert.deepEqual(await owners({ status: "active", ticketId: a, limit: 1 }), [11]);
  assert.deepEqual(await owners({ status: "active" }), [12, "router", 21, 11]);
  assert.deepEqual(await owners({ status: "active", limit: 2 }), [21, 11]);
  assert.deepEqual(await owners({ ticketId: a }), [12, 11, 13]);
  reads.length = 0;
  assert.deepEqual(await owners(undefined), [12, "router", 21, 11, 13]);
  assert.deepEqual(reads.slice(0, 3), ["ticket-index", `ticket:${a}`, `ticket:${b}`]);
});

test("Router opening limits old Workers without hiding active work or reading closed questions", async () => {
  const current = ticket(a, [
    { ...worker(10), status: "running", progress: "Still working" },
    worker(11, 1),
    ...history,
  ]);
  const ticketReads: string[] = [];
  const questionReads: string[] = [];
  const reader = {
    async snapshot(doc: unknown, id: string) {
      if (doc === TicketIndexDoc) {
        return { openIds: [current.id], closedIds: [b], blockedCount: 0 };
      }
      if (doc === TicketDoc) {
        ticketReads.push(id);
        return id === current.id ? { ticket: current } : undefined;
      }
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
  } as unknown as DocumentReader;
  const opening = await routerOpening(reader, context);
  assert.deepEqual(ticketReads, [current.id]);
  assert.deepEqual(questionReads, ["q-999"]);
  assert.match(opening, /q-999: Ship\?/);
  assert.match(opening, /Still working/);
  assert.match(opening, /Worker w-11 /);
  assert.match(opening, /95 earlier Workers omitted/);
  assert.doesNotMatch(opening, /Worker w-1094 /);
  assert.match(opening, /Worker w-1095 /);
  current.round = 2;
  for (const item of current.workers.slice(-1)) item.round = 2;
  const reopened = await routerOpening(reader, context);
  assert.doesNotMatch(reopened, /Worker w-1098 /);
  assert.match(reopened, /Worker w-1099 /);
});

test("task operations require an exact board-visible ID of a shell Pi task owned by that conversation", async () => {
  const owner = { kind: "ticket" as const, ticketId: a, workerId: WorkerId.from(10) };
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
    state: { status: "running", checkpoint: { phase: "run" } },
  };
  const piTasks = new Map<number, TaskRecord<JsonValue, JsonValue, unknown>>([[10, shellTask]]);
  const boardTasks = [task(20, { id: id10 })];
  const { reader, reads } = source([ticket(a, [worker(10, 1)])], { 10: boardTasks });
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
    commit: async () => {
      throw new Error("unexpected commit");
    },
  });
  const manager = new TaskManager();

  await assert.rejects(
    readTaskOutput(session, manager, owner, BackgroundTaskId.from(1), undefined, context),
    {
      code: "task_not_found",
    },
  );
  await assert.rejects(killTask(session, manager, owner, BackgroundTaskId.from(1), context), {
    code: "task_not_found",
  });
  assert.deepEqual(touched, []);
  assert.ok(!reads.includes("10:task-10"), "missing task must not load unrelated task documents");

  piTasks.delete(10);
  await assert.rejects(readTaskOutput(session, manager, owner, id10, undefined, context), {
    code: "task_not_found",
  });
  await assert.rejects(killTask(session, manager, owner, id10, context), {
    code: "task_not_found",
  });

  for (const invalid of [
    { ...shellTask, id: durableTaskIdOf(BackgroundTaskId.from(11)) },
    { ...shellTask, conversationId: 11 as ConversationId },
    { ...shellTask, kind: "pi.live.run" },
    { ...shellTask, background: false },
  ]) {
    piTasks.set(10, invalid);
    await assert.rejects(readTaskOutput(session, manager, owner, id10, undefined, context), {
      code: "task_not_found",
    });
    await assert.rejects(killTask(session, manager, owner, id10, context), {
      code: "task_not_found",
    });
  }
  assert.deepEqual(touched, []);
});
