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
import { handoffTask, killTask, listTasks, readTaskOutput } from "../src/task-ops.ts";

function worker(serial: number): StoredWorker {
  return {
    id: WorkerId.from(serial),
    cwd: "/workspace",
    title: `Work ${serial}`,
    startedAt: 1,
    updatedAt: 1,
  };
}

function ticket(id: TicketId, workers: StoredWorker[]): StoredTicket {
  return {
    id,
    content: `# ${id}\n`,
    revision: 1,
    workerIds: workers.map((item) => item.id),
    workers,
    createdAt: 1,
    contentUpdatedAt: 1,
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

function runOf(tickets: StoredTicket[], conversationId: number) {
  for (const item of tickets)
    for (const worker of item.workers)
      if (WorkerId.number(worker.id) === conversationId) return { ticketId: item.id, worker };
  return undefined;
}

function source(tickets: StoredTicket[], tasks: Record<number, BackgroundTaskRecord[]>) {
  const byId = new Map(tickets.map((item) => [item.id, item]));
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
      if (doc === WorkerRunDoc) return runOf(tickets, Number(arg1));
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
            return runOf(tickets, convId) ?? {};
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
      if (doc === WorkerRunDoc) return runOf([current], Number(id));
      if (doc === LiveDoc)
        return ["10", "111"].includes(String(id))
          ? { run: { taskId: 1, inputs: [], turns: 0 } }
          : {};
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
  assert.ok(opening);
  assert.deepEqual(ticketReads, [current.id]);
  assert.deepEqual(questionReads, ["q-999"]);
  assert.match(opening, /q-999 \[pending\]: Ship\?/);
  assert.ok(opening.includes(`- ${current.id} [open, running]`));
  assert.match(opening, /- w-10 \[running\]/);
  assert.match(opening, /- w-105 /);
  assert.doesNotMatch(opening, /- w-106 |- w-1094 |- w-1095 /);
  assert.match(opening, /- w-111 \[running\]/);
  assert.doesNotMatch(opening, /Recently closed Tickets:|t-2/);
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

test("task listing shows result-less Pi faults as failed and hides attached commands", async () => {
  const shell = (id: number, caller: object, state: object) => ({
    id: durableTaskIdOf(BackgroundTaskId.from(id)),
    conversationId: 1,
    kind: BACKGROUND_SHELL_TASK_NAME,
    version: 1,
    input: { command: `command ${id}`, shell: "bash", caller },
    background: true,
    abortRequested: false,
    startedAt: id,
    state,
  });
  const model = { toolTaskId: 5, mode: "model", key: "k1" };
  const faulted = {
    status: "terminal",
    outcome: { status: "faulted", error: { message: "boom" } },
  };
  const running = (detached: boolean) => ({
    status: "running",
    checkpoint: { phase: "run", detached },
  });
  const stored = [
    shell(501, model, faulted),
    shell(502, model, running(false)),
    shell(503, model, running(true)),
  ];
  const reader = {
    commit: (change: (tx: unknown) => unknown) =>
      change({
        scanTasks: ({ status }: { status?: string }) => ({
          items: stored.filter(
            (item) => !status || (item.state as { status: string }).status === status,
          ),
        }),
      }),
  };
  const list = async (status: "all" | "active") =>
    (await listTasks(reader as never, { kind: "router" }, { status }, context)).map(
      (item) => [item.id, item.status] as const,
    );
  const active = [BackgroundTaskId.from(503), "running"];
  assert.deepEqual(await list("active"), [active]);
  assert.deepEqual(await list("all"), [active, [BackgroundTaskId.from(501), "failed"]]);
});
