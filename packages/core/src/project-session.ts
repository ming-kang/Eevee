import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Cursor, Harness, Storage } from "@earendil-works/pi-durable";
import { ProjectId, QuestionId, TicketId, WorkerId } from "@eevee/protocol";
import { isRetryTaskSleep } from "./agent-state.ts";
import {
  type AgentSchedule,
  AgentScheduleDoc,
  lastSerialCounter,
  ProjectIndexDoc,
  RouterQuestionDoc,
  TicketDoc,
  TicketIndexDoc,
  WorkerRunDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { directoryRef } from "./router-files.ts";
import { indexedTicketIds } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

export function hasScheduledWork(schedule: AgentSchedule | undefined): boolean {
  return (
    schedule !== undefined &&
    (schedule.items.length > 0 ||
      Object.keys(schedule.deliveryFrom).length > 0 ||
      schedule.batches !== undefined)
  );
}

export async function storageHasUnfinishedWork(
  storage: Storage,
  context: Context,
): Promise<boolean> {
  for (const status of ["pending", "running", "waiting", "completing"] as const) {
    let cursor: Cursor | undefined;
    do {
      const page = await storage.scanTasks({ status }, 20, cursor, context);
      if (page.items.length > 0) return true;
      cursor = page.next;
    } while (cursor);
  }
  let sleepCursor: Cursor | undefined;
  do {
    const page = await storage.scanTasks({ status: "sleeping" }, 20, sleepCursor, context);
    if (page.items.some(isRetryTaskSleep)) return true;
    sleepCursor = page.next;
  } while (sleepCursor);
  const schedule = await storage.findDocument(
    { scope: { kind: "session" }, kind: AgentScheduleDoc.definition.kind },
    "current",
    context,
  );
  if (!schedule) return false;
  const document = await storage.document(schedule.id, "current", context);
  return hasScheduledWork(document?.value as AgentSchedule | undefined);
}

// Harness.open writes task recovery to storage, so ownership is checked before it.
export async function inspectProjectSession(
  storage: Storage,
  projectId: ProjectId,
  allowCreation = true,
): Promise<"new" | "existing"> {
  ProjectId.parse(projectId);
  const context = BACKGROUND_CONTEXT;
  const scope = { kind: "session" } as const;
  const record = await storage.findDocument(
    { scope, kind: ProjectIndexDoc.definition.kind },
    "current",
    context,
  );
  if (record) {
    const project = await storage.document(record.id, "current", context);
    if (project?.value.projectId !== projectId)
      throw new Error("Project session ownership mismatch");
    return "existing";
  }
  if (allowCreation) {
    const pages = await Promise.all([
      storage.scanDocuments({ scope, at: "current" }, 1, undefined, context),
      storage.scanConversations({}, 1, undefined, context),
      storage.scanTasks({}, 1, undefined, context),
      storage.scanSubmissions({}, 1, undefined, context),
    ]);
    if (pages.every((page) => page.items.length === 0)) return "new";
  }
  throw new Error("Missing project session ownership");
}

export async function verifyProjectSession(
  harness: Harness,
  projectId: ProjectId,
  state: "new" | "existing",
): Promise<void> {
  const context = BACKGROUND_CONTEXT;
  if (state === "new") {
    await harness.commit(async (tx) => {
      (await tx.doc(ProjectIndexDoc)).projectId = projectId;
      await tx.doc(TicketIndexDoc);
    }, context);
  }
  const [project, tickets] = await Promise.all([
    harness.snapshot(ProjectIndexDoc, context),
    harness.snapshot(TicketIndexDoc, context),
  ]);
  if (project?.projectId !== projectId) throw new Error("Project session ownership mismatch");
  if (!tickets) throw new Error("Missing Ticket serial counter");
  const lastTicket = lastSerialCounter(tickets.lastTicket, "Ticket");
  const newest = indexedTicketIds(tickets).at(-1);
  if (newest && TicketId.number(newest) > lastTicket)
    throw new Error("Ticket serial counter is behind the Ticket index");
  const lastQuestion = lastSerialCounter(project.lastQuestion, "Question");
  if (lastQuestion > 0) {
    const id = QuestionId.from(lastQuestion);
    const question = await harness.snapshot(RouterQuestionDoc, id, context);
    if (question?.id !== id)
      throw new Error("Question serial counter points to a missing question");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function unsupportedFormat(where: string, problem: string): ProjectError {
  const message = `Unsupported Ticket data format in ${where} (${problem}). Preserve the original project files; this Eevee build only opens its current Ticket structure and does not migrate older or damaged records.`;
  return new ProjectError("project_data_unsupported", message, { detail: message });
}

function readTicketSummary(
  value: unknown,
  key: string | undefined,
): { id: TicketId; closed: boolean; workerIds: WorkerId[] } {
  if (!isRecord(value))
    throw unsupportedFormat(`TicketDoc ${key ?? "unknown"}`, "missing ticket record");
  const missing: string[] = [];
  if (!TicketId.is(value.id)) missing.push("id");
  else if (key !== value.id) missing.push(`id does not match document key ${key}`);
  if (typeof value.content !== "string") missing.push("content");
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1)
    missing.push("revision");
  if (!Array.isArray(value.workerIds) || !value.workerIds.every((id) => WorkerId.is(id)))
    missing.push("workerIds");
  if (!isFiniteNumber(value.createdAt)) missing.push("createdAt");
  if (!isFiniteNumber(value.contentUpdatedAt)) missing.push("contentUpdatedAt");
  if (!isFiniteNumber(value.updatedAt)) missing.push("updatedAt");
  if (value.closedAt !== undefined && !isFiniteNumber(value.closedAt)) missing.push("closedAt");
  if (missing.length > 0)
    throw unsupportedFormat(
      `Ticket ${typeof value.id === "string" ? value.id : (key ?? "unknown")}`,
      `missing or invalid fields: ${missing.join(", ")}`,
    );
  return {
    id: value.id as TicketId,
    closed: value.closedAt !== undefined,
    workerIds: value.workerIds as WorkerId[],
  };
}

function checkWorkerRun(value: unknown, workerId: WorkerId, ticketId: TicketId): void {
  if (!isRecord(value))
    throw unsupportedFormat(`Worker ${workerId} on ${ticketId}`, "invalid value");
  if (value.ticketId !== ticketId)
    throw unsupportedFormat(
      `Worker ${workerId} on Ticket ${ticketId}`,
      `run.ticketId ${String(value.ticketId)} does not match owning Ticket`,
    );
  if (!isRecord(value.worker))
    throw unsupportedFormat(`Worker ${workerId} on Ticket ${ticketId}`, "missing worker record");
  const worker = value.worker;
  const missing: string[] = [];
  if (worker.id !== workerId) missing.push("id mismatch");
  if (typeof worker.title !== "string") missing.push("title");
  if (typeof worker.cwd !== "string" || !directoryRef(worker.cwd)) missing.push("cwd");
  if (!isFiniteNumber(worker.startedAt)) missing.push("startedAt");
  if (!isFiniteNumber(worker.updatedAt)) missing.push("updatedAt");
  if (worker.closedAt !== undefined && !isFiniteNumber(worker.closedAt)) missing.push("closedAt");
  if (missing.length > 0)
    throw unsupportedFormat(
      `Worker ${workerId} on Ticket ${ticketId}`,
      `missing or invalid fields: ${missing.join(", ")}`,
    );
}

export async function verifyProjectDataFormat(storage: Storage): Promise<void> {
  const context = BACKGROUND_CONTEXT;
  const scope = { kind: "session" } as const;
  const indexedClosed = new Map<TicketId, boolean>();
  const indexRecord = await storage.findDocument(
    { scope, kind: TicketIndexDoc.definition.kind },
    "current",
    context,
  );
  if (indexRecord) {
    const indexDoc = await storage.document(indexRecord.id, "current", context);
    const index: unknown = indexDoc?.value;
    if (
      !isRecord(index) ||
      !Array.isArray(index.openIds) ||
      !index.openIds.every((id) => TicketId.is(id)) ||
      !Array.isArray(index.closedIds) ||
      !index.closedIds.every((id) => TicketId.is(id))
    )
      throw unsupportedFormat("TicketIndexDoc", "invalid openIds or closedIds");
    for (const [ids, closed] of [
      [index.openIds, false],
      [index.closedIds, true],
    ] as const) {
      for (const id of ids) {
        if (indexedClosed.has(id))
          throw unsupportedFormat("TicketIndexDoc", `duplicate or overlapping entry ${id}`);
        indexedClosed.set(id, closed);
      }
    }
  }

  const foundIndexed = new Set<TicketId>();
  const workerTickets = new Map<WorkerId, TicketId>();
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanDocuments(
      { scope, at: "current", kind: TicketDoc.definition.kind },
      100,
      cursor,
      context,
    );
    const docs = await Promise.all(
      page.items.map((record) => storage.document(record.id, "current", context)),
    );
    for (const doc of docs) {
      if (!doc) continue;
      const ticket = readTicketSummary(doc.value.ticket, doc.record.key);
      const expectedClosed = indexedClosed.get(ticket.id);
      if (expectedClosed !== undefined) {
        if (expectedClosed !== ticket.closed)
          throw unsupportedFormat(
            `Ticket ${ticket.id}`,
            `closedAt ${ticket.closed ? "set" : "absent"} conflicts with ${expectedClosed ? "closedIds" : "openIds"} membership`,
          );
        foundIndexed.add(ticket.id);
      }
      for (const workerId of ticket.workerIds) {
        const owner = workerTickets.get(workerId);
        if (owner !== undefined)
          throw unsupportedFormat(
            `Worker ${workerId}`,
            `listed more than once (Tickets ${owner} and ${ticket.id})`,
          );
        workerTickets.set(workerId, ticket.id);
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);

  for (const id of indexedClosed.keys()) {
    if (!foundIndexed.has(id))
      throw unsupportedFormat(`Ticket ${id}`, "listed in TicketIndexDoc but TicketDoc is missing");
  }

  const workers = [...workerTickets];
  for (let offset = 0; offset < workers.length; offset += 32) {
    await Promise.all(
      workers.slice(offset, offset + 32).map(async ([workerId, ticketId]) => {
        const conversationId = workerConversationId(workerId);
        const record = await storage.findDocument(
          { scope: { kind: "conversation", conversationId }, kind: WorkerRunDoc.definition.kind },
          "current",
          context,
        );
        const doc = record ? await storage.document(record.id, "current", context) : undefined;
        if (!doc)
          throw unsupportedFormat(
            `Worker ${workerId} on Ticket ${ticketId}`,
            "WorkerRunDoc is missing",
          );
        checkWorkerRun(doc.value, workerId, ticketId);
      }),
    );
  }
}
