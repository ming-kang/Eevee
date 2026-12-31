import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { canonicalJson } from "@eevee/agent";
import { isClosedTicket, TicketId, type TicketTextEditRequest, ticketTitle } from "@eevee/protocol";
import {
  nextSerialCounter,
  type TicketChange,
  TicketDoc,
  TicketIndexDoc,
  TicketReceiptDoc,
  type TicketRecord,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { recordUserTicketFactInTx } from "./notice.ts";
import { invalidateTicketQuestionsInTx } from "./question-ops.ts";
import type { FileTargets, ProjectFiles } from "./router-files.ts";
import { closeTicketInTx, idleTicketWorkers, openTicketInTx } from "./ticket-closure.ts";
import { editTicketInTx, queueTicketGuidance, validateTicketGuidanceInTx } from "./ticket-edits.ts";
import { requireTicketRecordInTx, retireTicket } from "./ticket-store.ts";

export type CreateTicketInput = { readonly content: string };

type Base = { ticketId: TicketId; revision: number };

export type RouterTicketCommand =
  | ({ action: "open" } & CreateTicketInput)
  | ({ action: "open" } & Base)
  | ({ action: "edit"; ticketId: TicketId } & TicketTextEditRequest)
  | ({ action: "close"; edits?: TicketTextEditRequest["edits"] } & Base);

export type UserTicketCommand =
  ({ action: "open" } & Base) | ({ action: "close" } & Base) | ({ action: "delete" } & Base);

type ExistingTicketCommand = Exclude<RouterTicketCommand, { content: string }> | UserTicketCommand;

type Mutation =
  { by: "router"; command: RouterTicketCommand } | { by: "user"; command: UserTicketCommand };

async function createTicketInTx(tx: Tx, content: string, now: number): Promise<TicketRecord> {
  if (typeof content !== "string" || !content.trim())
    throw new ProjectError("invalid_request", "Ticket content must be non-empty Markdown.");
  const index = await tx.doc(TicketIndexDoc);
  const serial = nextSerialCounter(index.lastTicket, "Ticket");
  const id = TicketId.from(serial);
  const doc = await tx.doc(TicketDoc, id, null);
  if (doc.ticket !== undefined)
    throw new ProjectError(
      "internal_error",
      `Ticket ${id} already exists; refusing to overwrite it.`,
    );
  index.lastTicket = serial;
  index.openIds.push(id);
  const record: TicketRecord = {
    id,
    content,
    revision: 1,
    workerIds: [],
    createdAt: now,
    contentUpdatedAt: now,
    updatedAt: now,
  };
  doc.ticket = record;
  return record;
}

async function updateTicketInTx(
  tx: Tx,
  ticket: TicketRecord,
  command: ExistingTicketCommand,
  now: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(command.revision) || command.revision < 1)
    throw new ProjectError("invalid_request", "Ticket revision must be a positive integer.");
  if (ticket.revision !== command.revision)
    throw new ProjectError(
      "revision_conflict",
      `Ticket ${ticket.id} is now revision ${ticket.revision} (not ${command.revision}). Read eevee:${ticket.id} before retrying.`,
    );
  switch (command.action) {
    case "open":
      return openTicketInTx(tx, ticket);
    case "edit":
      return editTicketInTx(ticket, command.edits, now);
    case "close": {
      if ("edits" in command && command.edits !== undefined)
        editTicketInTx(ticket, command.edits, now);
      if (!(await closeTicketInTx(tx, ticket, now))) return false;
      await invalidateTicketQuestionsInTx(tx, ticket.id, now);
      return true;
    }
    case "delete": {
      if (!isClosedTicket(ticket))
        throw new ProjectError("ticket_busy", `Close Ticket ${ticket.id} before deleting it.`);
      await idleTicketWorkers(tx, ticket);
      await retireTicket(tx, ticket);
      return true;
    }
  }
}

function userFact({ action, ticketId: id }: UserTicketCommand): string {
  if (action === "open") return `User reopened Ticket ${id}. This alone does not ask for new work.`;
  if (action === "close")
    return `User closed Ticket ${id}. Do not reopen it unless the user asks. Any earlier unhandled messages or questions for this Ticket are superseded by this closure.`;
  return `User deleted Ticket ${id}. Do not recreate it unless the user asks. Any earlier unhandled messages or questions for this Ticket are superseded by its deletion.`;
}

async function applyChange(
  tx: Tx,
  mutation: Mutation,
  root?: ConversationHandle,
  guidanceTargets?: ReadonlyMap<string, FileTargets>,
): Promise<TicketChange> {
  const { command } = mutation;
  const now = Date.now();
  if ("content" in command) {
    const ticket = await createTicketInTx(tx, command.content, now);
    return {
      id: ticket.id,
      revision: ticket.revision,
      title: ticketTitle(ticket.content),
      changed: true,
    };
  }
  const ticket = await requireTicketRecordInTx(tx, command.ticketId);
  const { id, revision } = ticket;
  const changed = await updateTicketInTx(tx, ticket, command, now);
  if (command.action === "delete") {
    if (root) await recordUserTicketFactInTx(tx, root, { ticketId: id, body: userFact(command) });
    return { id, revision, title: "", changed };
  }
  if (command.action === "edit" && command.guidance && !changed)
    await validateTicketGuidanceInTx(tx, ticket, command.guidance);
  if (changed) {
    ticket.revision = nextSerialCounter(revision, "Ticket revision");
    ticket.updatedAt = Math.max(ticket.updatedAt, now);
    if (command.action === "edit" && command.guidance) {
      await queueTicketGuidance(tx, ticket, command.guidance, now, guidanceTargets);
    } else if (
      root &&
      mutation.by === "user" &&
      (command.action === "open" || command.action === "close")
    ) {
      await recordUserTicketFactInTx(tx, root, {
        ticketId: id,
        body: userFact({ action: command.action, ticketId: id, revision }),
      });
    }
  }
  return {
    id,
    revision: ticket.revision,
    title: ticketTitle(ticket.content),
    changed,
  };
}

export async function mutateTicket(
  host: Pick<Harness, "commit" | "conversation">,
  mutation: Mutation,
  requestId: string,
  context: Context,
  files?: ProjectFiles,
): Promise<TicketChange> {
  const validRequestId =
    typeof requestId === "string" &&
    (mutation.by === "user"
      ? /^[A-Za-z0-9._:-]{1,128}$/.test(requestId)
      : requestId.length > 0 && requestId.length <= 128);
  if (!validRequestId)
    throw new ProjectError("invalid_request", "Ticket mutation requires a valid request ID.");
  const root =
    mutation.by === "user" ? await host.conversation(ROOT_CONVERSATION_ID, context) : undefined;
  if (mutation.by === "user" && !root)
    throw new ProjectError("not_ready", "Router is not available.");
  const guidanceTargets = new Map<string, FileTargets>();
  if (files && mutation.command.action === "edit" && Array.isArray(mutation.command.guidance)) {
    for (const item of mutation.command.guidance) {
      if (typeof item?.message !== "string" || guidanceTargets.has(item.message)) continue;
      const targets = await files.prepare(item.message);
      if (targets) guidanceTargets.set(item.message, targets);
    }
  }
  const key = `${mutation.by}:${requestId}`;
  const fingerprint = createHash("sha256").update(canonicalJson(mutation.command)).digest("hex");
  return host.commit(async (tx) => {
    const doc = await tx.doc(TicketReceiptDoc, key, null);
    if (doc.receipt) {
      if (doc.receipt.fingerprint !== fingerprint)
        throw new ProjectError(
          "idempotency_mismatch",
          `Request ${requestId} was already used for another Ticket operation.`,
        );
      return { ...doc.receipt.result };
    }
    const result = await applyChange(tx, mutation, root, guidanceTargets);
    doc.receipt = { fingerprint, result: { ...result } };
    return result;
  }, context);
}
