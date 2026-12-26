import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Cursor, Harness, Storage } from "@earendil-works/pi-durable";
import { ProjectId, QuestionId, TicketId } from "@eevee/protocol";
import { isRetryTaskSleep } from "./agent-state.ts";
import {
  type AgentSchedule,
  AgentScheduleDoc,
  lastSerialCounter,
  ProjectIndexDoc,
  RouterQuestionDoc,
  TicketIndexDoc,
} from "./docs.ts";
import { indexedTicketIds } from "./ticket-store.ts";

export function hasScheduledWork(schedule: AgentSchedule | undefined): boolean {
  return (
    schedule !== undefined &&
    (schedule.items.length > 0 || Object.keys(schedule.deliveryFrom).length > 0)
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
