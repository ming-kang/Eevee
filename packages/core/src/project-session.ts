import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, Storage } from "@earendil-works/pi-durable";
import { ProjectId, QuestionId, TicketId } from "@eevee/protocol";
import { lastSerialCounter, ProjectIndexDoc, RouterQuestionDoc, TicketIndexDoc } from "./docs.ts";
import { indexedTicketIds } from "./ticket-store.ts";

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
