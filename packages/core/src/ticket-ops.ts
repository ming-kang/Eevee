import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type {
  ConversationHandle,
  ConversationId,
  DocumentReader,
  Tx,
  UserInput,
} from "@earendil-works/pi-durable";
import type { TaskManager } from "@eevee/agent";
import type { CreateTicketRequest, EditTicketRequest, TicketView } from "@eevee/protocol";
import {
  generateTicketId,
  generateTodoId,
  ProjectIndexDoc,
  type ProjectIndexState,
  resolveTicketDoc,
  TicketDoc,
  type TicketDocState,
  type TicketId,
  type TicketTodoItem,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { expirePendingInboxInTx } from "./inbox-ops.ts";
import { notifyTicketUpdatedInTx } from "./notice.ts";
import { applyTodoOps, createInitialTodos } from "./todo-ops.ts";
import { readTicketView } from "./views.ts";

export type ProjectMutationHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  now?(): number;
};

export type TicketTxContext = {
  readonly tx: Tx;
  readonly index: ProjectIndexState;
  readonly ticket: TicketDocState;
  readonly now: number;
};

export function validateUserInput(content: UserInput): void {
  const empty =
    typeof content === "string"
      ? content.trim() === ""
      : !Array.isArray(content) || content.length === 0;
  if (empty) throw new ProjectError("invalid_message", "Message content must not be empty.");
}

export async function readTicketViewByRawId(
  reader: DocumentReader,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<TicketView> {
  const ticket = await resolveTicketDoc(reader, rawTicketId, context);
  return readTicketView(reader, ticket.id, context, taskManager);
}

export async function loadTicketInTx(
  tx: Tx,
  ticketId: TicketId,
): Promise<{ readonly index: ProjectIndexState; readonly ticket: TicketDocState }> {
  const index = await tx.doc(ProjectIndexDoc);
  if (!index.ticketOrder.includes(ticketId)) {
    throw new ProjectError("ticket_not_found", `Unknown ticket ${ticketId}`);
  }
  const ticket = await tx.doc(TicketDoc, ticketId, null);
  return { index, ticket };
}

export function mutateTicketInTx<T>(
  host: ProjectMutationHost,
  ticketId: TicketId,
  mutate: (ctx: TicketTxContext) => T | Promise<T>,
  context: Context,
): Promise<T> {
  return host.commit(async (tx) => {
    const { index, ticket } = await loadTicketInTx(tx, ticketId);
    return mutate({ tx, index, ticket, now: host.now?.() ?? Date.now() });
  }, context);
}

export function assertDraftTicket(
  ticket: Readonly<TicketDocState>,
  action: "delete" | "start",
): void {
  if (ticket.status === "draft" && ticket.execution === undefined) return;
  throw new ProjectError(
    "invalid_action",
    action === "delete"
      ? `Cannot delete ticket ${ticket.id} (status: ${ticket.status}); only draft tickets can be deleted.`
      : `Ticket ${ticket.id} is already ${ticket.status}; only draft tickets can be started.`,
  );
}

function assertEditable(ticket: Readonly<TicketDocState>, expectedRevision: number): void {
  if (ticket.status !== "draft" && ticket.status !== "open") {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${ticket.id} is ${ticket.status} and cannot be edited.`,
    );
  }
  if (ticket.revision !== expectedRevision) {
    throw new ProjectError(
      "revision_conflict",
      `Ticket ${ticket.id} revision conflict: expected ${expectedRevision}, current ${ticket.revision}.`,
    );
  }
}

function assertForkable(ticket: Readonly<TicketDocState>): void {
  if (ticket.status !== "done" && ticket.status !== "cancelled") {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${ticket.id} is ${ticket.status}; only done or cancelled tickets can be forked.`,
    );
  }
}

async function createDraftTicketInTx(
  tx: Tx,
  index: ProjectIndexState,
  now: number,
  fields: {
    readonly title: string;
    readonly body: string;
    readonly todos: TicketTodoItem[];
    readonly sourceTicketId?: TicketId;
  },
): Promise<TicketId> {
  const id = generateTicketId(index.ticketOrder);
  index.ticketOrder.push(id);
  const ticket = await tx.doc(TicketDoc, id, null);
  ticket.id = id;
  ticket.title = fields.title;
  ticket.body = fields.body;
  ticket.todos = fields.todos;
  ticket.status = "draft";
  ticket.revision = 1;
  if (fields.sourceTicketId !== undefined) ticket.sourceTicketId = fields.sourceTicketId;
  ticket.createdAt = now;
  ticket.updatedAt = now;
  return id;
}

export async function createProjectTicket(
  host: ProjectMutationHost,
  input: CreateTicketRequest,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const title = input.title.trim();
  if (title === "") throw new ProjectError("invalid_ticket", "Ticket title must not be empty.");
  const todos = createInitialTodos(input.todos);
  const ticketId = await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    return createDraftTicketInTx(tx, index, host.now?.() ?? Date.now(), {
      title,
      body: input.body ?? "",
      todos,
    });
  }, context);
  return readTicketView(host, ticketId, context);
}

export async function editProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  input: EditTicketRequest,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  assertEditable(existing, input.expectedRevision);
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ProjectError("invalid_ticket", "Ticket title must not be empty.");
  }

  const workerConv =
    existing.execution === undefined
      ? undefined
      : await host.conversation(existing.execution.conversationId as ConversationId, context);

  await mutateTicketInTx(
    host,
    existing.id,
    async ({ tx, ticket, now }) => {
      assertEditable(ticket, input.expectedRevision);

      const nextTitle = input.title === undefined ? ticket.title : input.title.trim();
      const nextBody = input.body === undefined ? ticket.body : input.body;
      const specChanged = nextTitle !== ticket.title || nextBody !== ticket.body;
      const nextTodos =
        input.todoOps === undefined ? undefined : applyTodoOps(ticket.todos, input.todoOps);

      ticket.title = nextTitle;
      ticket.body = nextBody;
      if (nextTodos !== undefined) ticket.todos = nextTodos;
      if (input.note === null) delete ticket.note;
      else if (input.note !== undefined) ticket.note = input.note;
      ticket.revision += 1;
      ticket.updatedAt = now;

      if (
        specChanged &&
        ticket.status === "open" &&
        ticket.execution !== undefined &&
        ticket.execution.closedAt === undefined &&
        workerConv !== undefined
      ) {
        const convId = ticket.execution.conversationId as ConversationId;
        await notifyTicketUpdatedInTx(tx, workerConv, ticket, convId, now);
      }
    },
    context,
  );

  return readTicketView(host, existing.id, context);
}

export async function deleteProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketId> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  assertDraftTicket(existing, "delete");
  return mutateTicketInTx(
    host,
    existing.id,
    async ({ tx, index, ticket, now }) => {
      assertDraftTicket(ticket, "delete");
      await expirePendingInboxInTx(tx, index, ticket.id, now);
      index.ticketOrder.splice(index.ticketOrder.indexOf(ticket.id), 1);
      await tx.retireDoc(TicketDoc, ticket.id);
      return ticket.id;
    },
    context,
  );
}

export async function forkProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  assertForkable(existing);

  const forkedId = await mutateTicketInTx(
    host,
    existing.id,
    async ({ tx, index, ticket: source, now }) => {
      assertForkable(source);
      const seenTodos = new Set<string>();
      const todos: TicketTodoItem[] = source.todos.map((item) => {
        const id = generateTodoId(seenTodos);
        seenTodos.add(id);
        return { id, content: item.content, status: "pending" };
      });
      return createDraftTicketInTx(tx, index, now, {
        title: source.title,
        body: source.body,
        todos,
        sourceTicketId: source.id,
      });
    },
    context,
  );

  return readTicketView(host, forkedId, context);
}
