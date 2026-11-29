import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  BoardViewPayload,
  ProjectId,
  ProjectSummary,
  TicketRecordPayload,
  WorkerBoardItemPayload,
  WorkerId,
} from "@eevee/protocol";
import {
  aggregateProjectsStage,
  inferProjectNameFromWorkspaces,
  mergeWorkspacePaths,
  openBoardQuestions,
  partitionBoardTickets,
  partitionSidebarWorkers,
  promotePrimaryWorkspace,
  splitPathBreadcrumbs,
  workerStage,
  workspaceFolderName,
} from "../src/lib/workspace-nav.ts";

function makeWorker(
  id: string,
  status: WorkerBoardItemPayload["status"],
  overrides: Partial<WorkerBoardItemPayload> = {},
): WorkerBoardItemPayload {
  return {
    id: id as WorkerId,
    ticketId: "ticket-000001" as TicketRecordPayload["id"],
    name: `worker-${id}`,
    cwd: "/tmp/work",
    conversationId: 2,
    createdAt: 100,
    status,
    activeTaskCount: 0,
    tasks: [],
    ...overrides,
  };
}

function makeTicket(
  id: string,
  workerId: string | undefined,
  status: TicketRecordPayload["status"],
  overrides: Partial<TicketRecordPayload> = {},
): TicketRecordPayload {
  return {
    id: id as TicketRecordPayload["id"],
    ...(workerId ? { workerId: workerId as WorkerId } : {}),
    title: `Ticket ${id}`,
    body: "",
    todos: [],
    status,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function makeProject(id: string): ProjectSummary {
  return {
    id: id as ProjectId,
    title: id,
    workspaces: ["/tmp/work"],
    createdAt: 1,
    updatedAt: 1,
  };
}

test("partitionSidebarWorkers separates active and closed workers sorted by urgency and recency", () => {
  const { active, closed } = partitionSidebarWorkers([
    makeWorker("w1", "idle", { createdAt: 10 }),
    makeWorker("w2", "closed", { createdAt: 20, closedAt: 50 }),
    makeWorker("w3", "queued", { createdAt: 30 }),
    makeWorker("w4", "running", { createdAt: 15, activeTaskCount: 1 }),
    makeWorker("w5", "running", { createdAt: 40, activeTaskCount: 0 }),
    makeWorker("w6", "closed", { createdAt: 5, closedAt: 90 }),
  ]);

  assert.deepEqual(
    active.map((w) => w.id),
    ["w4", "w5", "w3", "w1"],
  );
  assert.deepEqual(
    closed.map((w) => w.id),
    ["w6", "w2"],
  );
  assert.equal(workerStage(makeWorker("w4", "running")), "working");
  assert.equal(workerStage(makeWorker("w3", "queued")), "queued");
  assert.equal(workerStage(makeWorker("w1", "idle")), "idle");
  assert.equal(workerStage(makeWorker("w2", "closed")), "done");
});

test("aggregateProjectsStage prioritizes answer over working over idle and excludes active project", () => {
  const idleProject = makeProject("p3");
  const projects = [makeProject("p1"), makeProject("p2"), idleProject];
  const boards: Record<string, BoardViewPayload> = {
    p1: {
      workers: [],
      tickets: [],
      questions: [
        {
          id: "q1" as BoardViewPayload["questions"][number]["id"],
          items: [{ question: "Proceed?" }],
          askedAt: 10,
        },
      ],
    },
    p2: {
      workers: [makeWorker("w1", "running")],
      tickets: [],
      questions: [],
    },
    p3: {
      workers: [makeWorker("w1", "idle")],
      tickets: [],
      questions: [],
    },
  };

  assert.equal(aggregateProjectsStage(projects, boards), "answer");
  assert.equal(aggregateProjectsStage(projects, boards, "p1" as ProjectId), "working");
  assert.equal(aggregateProjectsStage([idleProject], boards), "idle");
  assert.equal(openBoardQuestions(boards.p1).length, 1);
  assert.equal(openBoardQuestions(boards.p2).length, 0);
});

test("partitionBoardTickets partitions draft, open, and ended tickets and filters by worker when requested", () => {
  const tickets = [
    makeTicket("t1", "w1", "open", { createdAt: 10 }),
    makeTicket("t2", "w2", "open", { createdAt: 30 }),
    makeTicket("t3", "w1", "done", { createdAt: 5, closedAt: 40 }),
    makeTicket("t4", "w2", "cancelled", { createdAt: 15, closedAt: 20 }),
    makeTicket("t5", undefined, "draft", { createdAt: 12, updatedAt: 25 }),
    makeTicket("t6", undefined, "draft", { createdAt: 18, updatedAt: 50 }),
  ];

  const all = partitionBoardTickets(tickets);
  assert.deepEqual(
    all.draft.map((t) => t.id),
    ["t6", "t5"],
  );
  assert.deepEqual(
    all.open.map((t) => t.id),
    ["t2", "t1"],
  );
  assert.deepEqual(
    all.ended.map((t) => t.id),
    ["t3", "t4"],
  );

  const w1Only = partitionBoardTickets(tickets, "w1" as WorkerId);
  assert.deepEqual(w1Only.draft, []);
  assert.deepEqual(
    w1Only.open.map((t) => t.id),
    ["t1"],
  );
  assert.deepEqual(
    w1Only.ended.map((t) => t.id),
    ["t3"],
  );
});

test("workspace path helpers extract folder names, merge unique paths, promote primary, and infer default project name", () => {
  assert.equal(workspaceFolderName("/Users/asterin/Projects/Eevee"), "Eevee");
  assert.equal(workspaceFolderName("C:\\Users\\Asterin\\Projects\\Eevee\\"), "Eevee");
  assert.equal(workspaceFolderName("/"), "/");
  assert.equal(workspaceFolderName(""), "");

  const merged = mergeWorkspacePaths(["/ws/one"], " /ws/two \n/ws/one\n/ws/three ");
  assert.deepEqual(merged, {
    next: ["/ws/one", "/ws/two", "/ws/three"],
    added: 2,
    hadDuplicate: true,
  });

  assert.deepEqual(promotePrimaryWorkspace(["/ws/one", "/ws/two", "/ws/three"], "/ws/three"), [
    "/ws/three",
    "/ws/one",
    "/ws/two",
  ]);
  assert.deepEqual(promotePrimaryWorkspace(["/ws/one"], "/ws/missing"), ["/ws/one"]);

  assert.equal(inferProjectNameFromWorkspaces(["/Users/asterin/Projects/Eevee"]), "Eevee");
  assert.equal(
    inferProjectNameFromWorkspaces([], "C:\\Users\\Asterin\\Projects\\Elanor"),
    "Elanor",
  );
  assert.equal(inferProjectNameFromWorkspaces([], "~"), "");
  assert.equal(inferProjectNameFromWorkspaces([], "/"), "");

  assert.deepEqual(splitPathBreadcrumbs("C:\\Users\\Asterin\\Projects\\Eevee"), [
    { label: "C:", path: "C:\\" },
    { label: "Users", path: "C:\\Users" },
    { label: "Asterin", path: "C:\\Users\\Asterin" },
    { label: "Projects", path: "C:\\Users\\Asterin\\Projects" },
    { label: "Eevee", path: "C:\\Users\\Asterin\\Projects\\Eevee" },
  ]);
  assert.deepEqual(splitPathBreadcrumbs("/Users/asterin/Projects"), [
    { label: "/", path: "/" },
    { label: "Users", path: "/Users" },
    { label: "asterin", path: "/Users/asterin" },
    { label: "Projects", path: "/Users/asterin/Projects" },
  ]);
});
