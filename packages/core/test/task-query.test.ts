import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import { type BackgroundTaskRecord, TASK_DOCUMENT_KINDS, TASK_RECORD_DOC_KIND } from "@eevee/agent";
import {
  InboxItemDoc,
  ProjectIndexDoc,
  type StoredTicket,
  type StoredWorker,
  TicketsDoc,
} from "../src/docs.ts";
import { routerOpening } from "../src/router-opening.ts";
import { listProjectTasks } from "../src/task-ops.ts";

function worker(conversationId: number, activeTasks = 0): StoredWorker {
  return {
    n: conversationId,
    conversationId,
    activeTasks,
    cwd: "/workspace",
    title: `Work ${conversationId}`,
    status: "review",
    startedAt: 1,
    updatedAt: 1,
  };
}

function ticket(id: string, workers: StoredWorker[]): StoredTicket {
  return {
    id,
    title: id,
    body: "",
    todos: [],
    specVersion: 1,
    status: "review",
    workers,
    activeTasks: workers.reduce((sum, item) => sum + item.activeTasks, 0),
    failedTasks: 0,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    nextTodoSeq: 1,
  };
}

function task(startedAt: number, patch: Partial<BackgroundTaskRecord> = {}): BackgroundTaskRecord {
  return { id: "task-1", command: "build", status: "running", startedAt, ...patch };
}

function source(tickets: StoredTicket[], tasks: Record<number, BackgroundTaskRecord[]>) {
  const reads: string[] = [];
  const reader = {
    async snapshot(doc: { definition: { kind: string } }, owner: number, id: string) {
      const { kind } = doc.definition;
      if (doc === TicketsDoc) {
        reads.push("tickets");
        return { tickets };
      }
      if (kind === TASK_RECORD_DOC_KIND) {
        reads.push(`${owner}:${id}`);
        return tasks[owner]?.find((task) => task.id === id);
      }
      assert.ok(TASK_DOCUMENT_KINDS.has(kind), kind);
      reads.push(`board:${owner}`);
      return { order: tasks[owner]?.map((task) => task.id) ?? [] };
    },
  } as unknown as DocumentReader;
  return { reader, reads };
}

const a = "tk-0000000a";
const b = "tk-0000000b";
const history = Array.from({ length: 100 }, (_, i) => worker(1000 + i));

test("active project queries read only the Router and Workers with live tasks, including services after delivery", async () => {
  const service = task(20, { detached: true });
  const { reader, reads } = source(
    [ticket(a, history.slice(0, 50)), ticket(b, [worker(10, 1), ...history.slice(50)])],
    { 10: [service] },
  );
  assert.deepEqual(await listProjectTasks(reader, { status: "active" }), [
    { ...service, conversationId: 10, ticketId: b },
  ]);
  assert.deepEqual(reads, ["tickets", "board:1", "board:10", "10:task-1"]);
  reads.length = 0;
  assert.deepEqual(await listProjectTasks(reader, { status: "active", ticketId: a }), []);
  assert.deepEqual(reads, ["tickets"]);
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
    (await listProjectTasks(reader, options)).map((item) => item.conversationId);
  assert.deepEqual(await owners({ status: "active", ticketId: a }), [12, 11]);
  assert.deepEqual(reads, ["tickets", "board:11", "board:12", "11:task-1", "12:task-1"]);
  assert.deepEqual(await owners({ status: "active", ticketId: a, limit: 1 }), [11]);
  assert.deepEqual(await owners({ status: "active" }), [12, 1, 21, 11]);
  assert.deepEqual(await owners({ status: "active", limit: 2 }), [21, 11]);
  assert.deepEqual(await owners({ ticketId: a }), [12, 11, 13]);
  assert.deepEqual(await owners(undefined), [12, 1, 21, 11, 13]);
});

test("Router opening limits old Workers without hiding active work or reading closed Inbox items", async () => {
  const current = ticket(a, [
    { ...worker(10), status: "running", progress: "Still working" },
    worker(11, 1),
    ...history,
  ]);
  current.status = "running";
  const inboxReads: string[] = [];
  const reader = {
    async snapshot(doc: unknown, id: string) {
      if (doc === TicketsDoc) return { tickets: [current] };
      if (doc === ProjectIndexDoc) return { nextInboxSeq: 1001, pendingInboxIds: ["inb-999"] };
      if (doc !== InboxItemDoc) return;
      inboxReads.push(id);
      return {
        id,
        status: "pending",
        kind: "review",
        payload: { kind: "review", summary: "Ship?" },
        createdAt: 1,
        updatedAt: 1,
      };
    },
  } as unknown as DocumentReader;
  const opening = await routerOpening(reader, BACKGROUND_CONTEXT);
  assert.deepEqual(inboxReads, ["inb-999"]);
  assert.match(opening, /inb-999 review: Ship\?/);
  assert.match(opening, /Still working/);
  assert.match(opening, /Worker 11 /);
  assert.match(opening, /95 earlier Workers omitted/);
  assert.doesNotMatch(opening, /Worker 1094 /);
  assert.match(opening, /Worker 1095 /);
  current.closedThrough = 1098;
  const reopened = await routerOpening(reader, BACKGROUND_CONTEXT);
  assert.doesNotMatch(reopened, /Worker 1098 /);
  assert.match(reopened, /Worker 1099 /);
});
