import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type Storage } from "@earendil-works/pi-durable";
import { ProjectId, QuestionId, TicketId } from "@eevee/protocol";
import {
  lastNoteSerial,
  lastSerialCounter,
  NotesIndexDoc,
  ProjectIndexDoc,
  RouterQuestionDoc,
  TicketIndexDoc,
} from "./docs.ts";

const SESSION_VERSION = 1;

export const ProjectIdentityDoc = defineDoc<{ projectId?: ProjectId; version: number }>({
  kind: "eevee.project-identity",
  version: 1,
  scope: "session",
  initial: () => ({ version: SESSION_VERSION }),
  checkpointWhen: () => true,
});

function checkOwner(
  owner: { readonly projectId?: unknown; readonly version?: unknown } | undefined,
  projectId: ProjectId,
): void {
  if (owner?.version !== SESSION_VERSION) throw new Error("Incompatible project session version");
  if (owner.projectId !== projectId) throw new Error("Project session ownership mismatch");
}

// Harness.open can persist recovery transitions for running tasks before resume.
export async function inspectProjectSession(
  storage: Storage,
  projectId: ProjectId,
  allowCreation = true,
): Promise<"new" | "existing"> {
  ProjectId.parse(projectId);
  const context = BACKGROUND_CONTEXT;
  const scope = { kind: "session" } as const;
  const record = await storage.findDocument(
    { scope, kind: ProjectIdentityDoc.definition.kind },
    "current",
    context,
  );
  if (record) {
    const owner = await storage.document(record.id, "current", context);
    checkOwner(owner?.value, projectId);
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
      (await tx.doc(ProjectIdentityDoc)).projectId = projectId;
      await tx.doc(ProjectIndexDoc);
      await tx.doc(TicketIndexDoc);
      await tx.doc(NotesIndexDoc);
    }, context);
  }
  checkOwner(await harness.snapshot(ProjectIdentityDoc, context), projectId);
  const project = await harness.snapshot(ProjectIndexDoc, context);
  const tickets = await harness.snapshot(TicketIndexDoc, context);
  const notes = await harness.snapshot(NotesIndexDoc, context);
  if (!project || !tickets || !notes) throw new Error("Missing project serial counters");
  lastNoteSerial(project, notes);
  const lastTicket = lastSerialCounter(tickets.lastTicket, "Ticket");
  const newest = tickets.ids.at(-1);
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
