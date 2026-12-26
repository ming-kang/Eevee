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
} from "../src/docs.ts";
import { routerOpening } from "../src/router-opening.ts";
import { handoffTask, killTask, listProjectTasks, readTaskOutput } from "../src/task-ops.ts";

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
    anchorTaskId: 1 as TaskId,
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
      return undefined;
    },
    async commit<T>(change: (tx: unknown) => T): Promise<T> {
      return change({
        async doc(doc: unknown, id: TicketId) {
          assert.equal(doc, TicketDoc);
          return { ticket: byId.get(id) };
        },
        async conversation(id: ConversationId) {
          reads.push(`anchor:${id}`);
          return { owner: { taskId: 1 } };
        },
        async scanTasks(query: { kind?: string; conversationId?: number }) {
          const conversationId = query.conversationId;
          reads.push(conversationId === undefined ? "scan-tasks" : `scan:${conversationId}`);
          if (query.kind !== BACKGROUND_SHELL_TASK_NAME) return { items: [] };
          const items = Object.entries(tasks)
            .filter(([conv]) => conversationId === undefined || Number(conv) === conversationId)
            .flatMap(([conv, records]) => records.map((record) => piTask(Number(conv), record)));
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

test("active project queries read only the Router and Workers with live tasks", async () => {
  const service = task(20);
  const { reader, reads } = source(
    [ticket(a, history.slice(0, 50)), ticket(b, [worker(10), ...history.slice(50)])],
    { 10: [service] },
  );
  assert.deepEqual(await listProjectTasks(reader, { status: "active" }, context), [
    { ...service, workerId: WorkerId.from(10), ticketId: b },
  ]);
  assert.deepEqual(reads, [
    "ticket-index",
    `ticket:${a}`,
    `ticket:${b}`,
    "scan-tasks",
    "anchor:10",
  ]);
  reads.length = 0;
  assert.deepEqual(await listProjectTasks(reader, { status: "active", ticketId: a }, context), []);
  assert.deepEqual(reads, [`ticket:${a}`, "scan-tasks"]);
});

test("project Tasks cannot attribute a live task to a Ticket with a mismatched Anchor", async () => {
  const other = { ...ticket(a, [worker(10)]), anchorTaskId: 2 as TaskId };
  const { reader } = source([other], { 10: [task(1)] });
  await assert.rejects(listProjectTasks(reader, { ticketId: a, status: "active" }, context), {
    code: "ticket_not_found",
  });
});

test("scope precedes sorting and limiting, and unfiltered history includes inactive owners", async () => {
  const { reader, reads } = source(
    [ticket(a, [worker(11), worker(12), worker(13)]), ticket(b, [worker(21)])],
    {
      1: [task(15)],
      11: [task(30)],
      12: [task(5)],
      13: [task(10, { status: "completed", endedAt: 40 })],
      21: [task(20)],
    },
  );
  const owners = async (options: Parameters<typeof listProjectTasks>[1]) =>
    (await listProjectTasks(reader, options, context)).map((item) =>
      item.workerId === undefined ? "router" : WorkerId.number(item.workerId),
    );
  assert.deepEqual(await owners({ status: "active", ticketId: a }), [12, 11]);
  assert.ok(!reads.includes("anchor:13"), "worker without active Pi tasks is skipped");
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
