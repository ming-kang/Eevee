import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  type ConversationHandle,
  type ConversationId,
  type DocumentReader,
  LiveDoc,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  generateTicketId,
  NOTICE_ENTRY_KIND,
  ProjectBoardDoc,
  readBoard,
  readTicket,
  readWorker,
  resolveTicketId,
  TicketDoc,
  type TicketDocState,
  type TicketId,
  type TicketRecord,
  type TicketTodoItem,
  WorkerDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";

export type TicketMutationHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  now?(): number;
};

export type CreateTicketInput = {
  readonly title: string;
  readonly body?: string;
  readonly todos?: readonly TicketTodoItem[];
};

export type UpdateTicketInput = {
  readonly title?: string;
  readonly body?: string;
  readonly todos?: readonly TicketTodoItem[];
  readonly status?: "done" | "cancelled";
  readonly note?: string | null;
};

export function cloneTicketDoc(ticket: TicketDocState): TicketRecord {
  return {
    id: ticket.id,
    title: ticket.title,
    body: ticket.body,
    todos: ticket.todos.map((item) => ({ content: item.content, status: item.status })),
    status: ticket.status,
    ...(ticket.workerId === undefined ? {} : { workerId: ticket.workerId }),
    ...(ticket.note === undefined ? {} : { note: ticket.note }),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    ...(ticket.closedAt === undefined ? {} : { closedAt: ticket.closedAt }),
  };
}

export async function resolveTicketDoc(
  reader: DocumentReader,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketDocState> {
  const direct = await readTicket(reader, rawTicketId as TicketId, context);
  if (direct !== undefined && direct.createdAt > 0) return direct;
  const board = await readBoard(reader, context);
  if (board !== undefined) {
    const res = resolveTicketId(board.ticketOrder, rawTicketId);
    if (res.kind === "ambiguous") {
      throw new ProjectError(
        "ticket_ambiguous",
        `Ambiguous ticket id "${rawTicketId}"; matches: ${res.matches.join(", ")}.`,
      );
    }
    if (res.kind === "match") {
      const matched = await readTicket(reader, res.item, context);
      if (matched !== undefined) return matched;
    }
  }
  throw new ProjectError("ticket_not_found", `Unknown ticket ${rawTicketId}`);
}

export async function createProjectTicket(
  host: TicketMutationHost,
  input: CreateTicketInput,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketRecord> {
  const title = input.title.trim();
  if (title === "") {
    throw new ProjectError("invalid_ticket", "Ticket title must not be empty");
  }
  const todos = (input.todos ?? []).map((item) => ({
    content: item.content,
    status: item.status,
  }));
  return host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    const ticketId = generateTicketId(board.ticketOrder);
    board.ticketOrder.push(ticketId);
    const now = host.now?.() ?? Date.now();
    const ticket = await tx.doc(TicketDoc, ticketId, null);
    ticket.id = ticketId;
    ticket.title = title;
    ticket.body = input.body ?? "";
    ticket.todos = todos;
    ticket.status = "draft";
    ticket.createdAt = now;
    ticket.updatedAt = now;
    return cloneTicketDoc(ticket);
  }, context);
}

export async function updateProjectTicket(
  host: TicketMutationHost,
  rawTicketId: string,
  input: UpdateTicketInput,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly ticket: TicketRecord; readonly workerClosed: boolean }> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ProjectError("invalid_ticket", "Ticket title must not be empty");
  }
  if (
    input.status !== undefined &&
    (existing.status === "done" || existing.status === "cancelled")
  ) {
    throw new ProjectError(
      "ticket_already_closed",
      `Ticket ${existing.id} is already ${existing.status}.`,
    );
  }

  const workerSnapshot =
    existing.workerId === undefined
      ? undefined
      : await readWorker(host, existing.workerId, context);
  const [workerConv, workerLive] =
    workerSnapshot === undefined
      ? [undefined, undefined]
      : await Promise.all([
          host.conversation(workerSnapshot.conversationId, context),
          host.snapshot(LiveDoc, workerSnapshot.conversationId, context),
        ]);

  const committed = await host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    if (!board.ticketOrder.includes(existing.id)) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (input.status !== undefined && (ticket.status === "done" || ticket.status === "cancelled")) {
      throw new ProjectError(
        "ticket_already_closed",
        `Ticket ${existing.id} is already ${ticket.status}.`,
      );
    }

    const now = host.now?.() ?? Date.now();
    const nextTitle = input.title === undefined ? ticket.title : input.title.trim();
    const nextBody = input.body === undefined ? ticket.body : input.body;
    const specChanged = nextTitle !== ticket.title || nextBody !== ticket.body;

    ticket.title = nextTitle;
    ticket.body = nextBody;
    if (input.todos !== undefined) {
      ticket.todos = input.todos.map((item) => ({
        content: item.content,
        status: item.status,
      }));
    }
    if (input.note === null) {
      delete ticket.note;
    } else if (input.note !== undefined) {
      ticket.note = input.note;
    }
    ticket.updatedAt = now;

    let shouldAbortWorker = false;
    let workerClosed = false;

    if (input.status === "done" || input.status === "cancelled") {
      ticket.status = input.status;
      ticket.closedAt = now;
      if (ticket.workerId !== undefined && board.workerOrder.includes(ticket.workerId)) {
        const worker = await tx.doc(WorkerDoc, ticket.workerId, null);
        if (worker.closedAt === undefined) {
          worker.closedAt = now;
          shouldAbortWorker = true;
        }
        const kept = board.pendingStarts.filter((start) => start.workerId !== ticket.workerId);
        board.pendingStarts.splice(0, board.pendingStarts.length, ...kept);
        workerClosed = true;
      }
    } else if (
      specChanged &&
      ticket.status === "open" &&
      ticket.workerId !== undefined &&
      board.workerOrder.includes(ticket.workerId)
    ) {
      const worker = await tx.doc(WorkerDoc, ticket.workerId, null);
      if (worker.closedAt === undefined && workerConv !== undefined) {
        const noticeText = `Ticket ${ticket.id} ("${ticket.title}") specification was updated. Call ticket({ action: "read" }) to review the latest requirements.`;
        const noticeData = {
          type: "ticket_updated" as const,
          ticketId: ticket.id,
          title: ticket.title,
        };
        if (workerLive?.run !== undefined) {
          await workerConv.admit(tx, {
            type: "input",
            content: noticeText,
            whenBusy: "followUp",
            onAbort: "keep",
            entry: {
              kind: NOTICE_ENTRY_KIND,
              data: noticeData,
            },
          });
        } else {
          await workerConv.admit(tx, {
            type: "write",
            entry: {
              kind: NOTICE_ENTRY_KIND,
              data: noticeData,
              model: [{ role: "user", content: noticeText, timestamp: now }],
            },
          });
        }
      }
    }

    return {
      ticket: cloneTicketDoc(ticket),
      shouldAbortWorker,
      workerClosed,
    };
  }, context);

  if (committed.shouldAbortWorker && workerConv !== undefined) {
    await workerConv.abort(context, { background: true });
  }
  return { ticket: committed.ticket, workerClosed: committed.workerClosed };
}

export async function deleteProjectTicket(
  host: TicketMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketId> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (existing.status !== "draft" || existing.workerId !== undefined) {
    throw new ProjectError(
      "ticket_not_draft",
      `Cannot delete ticket ${existing.id} (status: ${existing.status}); only draft tickets without an assigned Worker can be deleted. Use close instead.`,
    );
  }
  return host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    const index = board.ticketOrder.indexOf(existing.id);
    if (index < 0) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (ticket.status !== "draft" || ticket.workerId !== undefined) {
      throw new ProjectError(
        "ticket_not_draft",
        `Cannot delete ticket ${existing.id} (status: ${ticket.status}); only draft tickets without an assigned Worker can be deleted. Use close instead.`,
      );
    }
    board.ticketOrder.splice(index, 1);
    await tx.retireDoc(TicketDoc, existing.id);
    return existing.id;
  }, context);
}
