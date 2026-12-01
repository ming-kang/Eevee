import { resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type CompactionSettings,
  ConversationBusy,
  type ConversationHandle,
  type ConversationId,
  configure,
  type DocumentReader,
  type InputSubmissionDraft,
  LiveDoc,
  type RegistrySnapshot,
  ROOT_CONVERSATION_ID,
  type Tx,
  UserEntry,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  isTaskActiveStatus,
  type ModelChoice,
  type TaskManager,
  TaskRecordDoc,
  TasksBoardDoc,
} from "@eevee/agent";
import type {
  CloseTicketRequest,
  CreateTicketRequest,
  EditTicketRequest,
  StartTicketRequest,
  TicketView,
} from "@eevee/protocol";
import {
  generateTicketId,
  generateTodoId,
  InboxItemDoc,
  ProjectIndexDoc,
  readProjectIndex,
  readTicket,
  resolveTicketId,
  TicketDoc,
  type TicketDocState,
  type TicketId,
  type TicketTodoItem,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import {
  admitNotice,
  admitNoticeWrite,
  collectAndRemoveInboxNotices,
  invalidateNoticesInTx,
  isNoticeForTicket,
  isStaleExecutionNotice,
  isTicketUpdatedNotice,
  settleRemovedNotices,
  type TicketUpdatedNoticeData,
} from "./notice.ts";
import {
  buildWorkerAgent,
  type ModelProfileEntry,
  parseModelSpec,
  type ToolPolicy,
} from "./roles.ts";
import { applyTodoOps, createInitialTodos } from "./todo-ops.ts";
import { deriveTicketActivity, formatWorkerBriefing, readTicketView } from "./views.ts";

export type ProjectMutationHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
  conversation(id: ConversationId, context: Context): Promise<ConversationHandle | undefined>;
  now?(): number;
};

export type AssertReadyFn = (
  target: "router" | "worker",
  options?: {
    readonly cwd?: string;
    readonly profile?: string;
    readonly model?: ModelChoice;
  },
) => void | Promise<void>;

export type ModelProfileResolver = {
  readonly modelProfileList?: () =>
    | readonly ModelProfileEntry[]
    | Promise<readonly ModelProfileEntry[]>;
  readonly resolveModelProfile?: (
    profileId: string,
  ) => ModelChoice | undefined | Promise<ModelChoice | undefined>;
};

export type ResolvedModelProfile = {
  readonly profileId: string;
  readonly model: ModelChoice;
};

export type StartTicketDeps = ModelProfileResolver & {
  readonly cwd: string;
  readonly models: Models;
  readonly registry: RegistrySnapshot;
  readonly defaultModel?: ModelChoice;
  readonly workerCompaction?: (
    model: ModelChoice | undefined,
  ) => CompactionSettings | null | undefined;
  readonly toolPolicy?: ToolPolicy;
  readonly assertReady?: AssertReadyFn;
  readonly requestPump?: () => void;
};

export type SendTicketDeps = ModelProfileResolver & {
  readonly models?: Models;
  readonly workerCompaction?: (
    model: ModelChoice | undefined,
  ) => CompactionSettings | null | undefined;
};

export type SendTicketInput = {
  readonly content: UserInput;
  readonly profile?: string;
  readonly model?: ModelChoice;
  readonly requestId?: string;
  readonly onAbort?: InputSubmissionDraft["onAbort"];
};

export type CloseTicketDeps = {
  readonly requestPump?: () => void;
};

export function validateUserInput(content: UserInput): void {
  if (typeof content === "string") {
    if (content.trim() === "") {
      throw new ProjectError("invalid_message", "Message content must not be empty.");
    }
    return;
  }
  if (!Array.isArray(content) || content.length === 0) {
    throw new ProjectError("invalid_message", "Message content must not be empty.");
  }
}

export async function resolveProfileChoice(
  resolver: ModelProfileResolver,
  rawProfile: string,
  models: Models,
): Promise<ResolvedModelProfile> {
  const trimmed = rawProfile.trim();
  if (trimmed === "") {
    throw new ProjectError("invalid_profile", "Model profile must not be empty.");
  }

  if (resolver.resolveModelProfile !== undefined) {
    const resolved = await resolver.resolveModelProfile(trimmed);
    if (resolved !== undefined) {
      if (models.getModel(resolved.provider, resolved.modelId) === undefined) {
        throw new ProjectError(
          "invalid_profile",
          `Model profile "${trimmed}" references unknown model ${resolved.provider}/${resolved.modelId}.`,
        );
      }
      return { profileId: trimmed, model: resolved };
    }
  }

  const list =
    resolver.modelProfileList === undefined ? undefined : await resolver.modelProfileList();
  if (list !== undefined) {
    const matched =
      list.find((entry) => entry.id === trimmed) ??
      list.find((entry) => entry.id.toLowerCase() === trimmed.toLowerCase());
    if (matched !== undefined) {
      if (models.getModel(matched.model.provider, matched.model.modelId) === undefined) {
        throw new ProjectError(
          "invalid_profile",
          `Model profile "${matched.id}" references unknown model ${matched.model.provider}/${matched.model.modelId}.`,
        );
      }
      return { profileId: matched.id, model: matched.model };
    }
  }

  if (trimmed.includes("/")) {
    const parsed = parseModelSpec(trimmed, models);
    if (parsed !== undefined) {
      return { profileId: trimmed, model: parsed };
    }
  }

  if (list !== undefined && list.length > 0) {
    const names = list.map((entry) => entry.id).join(", ");
    throw new ProjectError(
      "invalid_profile",
      `Unknown model profile "${trimmed}". Available profiles: ${names}.`,
    );
  }
  throw new ProjectError("invalid_profile", `Unknown model profile "${trimmed}".`);
}

export async function resolveTicketDoc(
  reader: DocumentReader,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketDocState> {
  const direct = await readTicket(reader, rawTicketId as TicketId, context);
  if (direct !== undefined && direct.createdAt > 0) return direct;
  const index = await readProjectIndex(reader, context);
  if (index !== undefined) {
    const res = resolveTicketId(index.ticketOrder, rawTicketId);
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

export async function readTicketViewByRawId(
  reader: DocumentReader,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
  taskManager?: TaskManager,
): Promise<TicketView> {
  const ticket = await resolveTicketDoc(reader, rawTicketId, context);
  return readTicketView(reader, ticket.id, context, taskManager);
}

async function countActiveTasksInTx(tx: Tx, conversationId: ConversationId): Promise<number> {
  const tasksBoard = await tx.doc(TasksBoardDoc, conversationId);
  let active = 0;
  for (const taskId of tasksBoard.order) {
    const record = await tx.doc(TaskRecordDoc, conversationId, taskId, null);
    if (isTaskActiveStatus(record.status)) active += 1;
  }
  return active;
}

export async function createProjectTicket(
  host: ProjectMutationHost,
  input: CreateTicketRequest,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const title = input.title.trim();
  if (title === "") {
    throw new ProjectError("invalid_ticket", "Ticket title must not be empty.");
  }
  const todos = createInitialTodos(input.todos);
  const ticketId = await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    const id = generateTicketId(index.ticketOrder);
    index.ticketOrder.push(id);
    const now = host.now?.() ?? Date.now();
    const ticket = await tx.doc(TicketDoc, id, null);
    ticket.id = id;
    ticket.title = title;
    ticket.body = input.body ?? "";
    ticket.todos = todos;
    ticket.status = "draft";
    ticket.revision = 1;
    ticket.createdAt = now;
    ticket.updatedAt = now;
    return id;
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
  if (existing.status !== "draft" && existing.status !== "open") {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${existing.id} is ${existing.status} and cannot be edited.`,
    );
  }
  if (existing.revision !== input.expectedRevision) {
    throw new ProjectError(
      "revision_conflict",
      `Ticket ${existing.id} revision conflict: expected ${input.expectedRevision}, current ${existing.revision}.`,
    );
  }
  if (input.title !== undefined && input.title.trim() === "") {
    throw new ProjectError("invalid_ticket", "Ticket title must not be empty.");
  }

  const workerConv =
    existing.execution === undefined
      ? undefined
      : await host.conversation(existing.execution.conversationId as ConversationId, context);

  await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (!index.ticketOrder.includes(existing.id)) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (ticket.status !== "draft" && ticket.status !== "open") {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${ticket.id} is ${ticket.status} and cannot be edited.`,
      );
    }
    if (ticket.revision !== input.expectedRevision) {
      throw new ProjectError(
        "revision_conflict",
        `Ticket ${ticket.id} revision conflict: expected ${input.expectedRevision}, current ${ticket.revision}.`,
      );
    }

    const nextTitle = input.title === undefined ? ticket.title : input.title.trim();
    const nextBody = input.body === undefined ? ticket.body : input.body;
    const specChanged = nextTitle !== ticket.title || nextBody !== ticket.body;
    const nextTodos =
      input.todoOps === undefined ? undefined : applyTodoOps(ticket.todos, input.todoOps);

    const now = host.now?.() ?? Date.now();
    ticket.title = nextTitle;
    ticket.body = nextBody;
    if (nextTodos !== undefined) ticket.todos = nextTodos;
    if (input.note === null) {
      delete ticket.note;
    } else if (input.note !== undefined) {
      ticket.note = input.note;
    }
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
      // Remove old ticket_updated from InboxDoc before admit(), then settle after admit().
      const supersededIds = await collectAndRemoveInboxNotices(
        tx,
        convId,
        (data) => isTicketUpdatedNotice(data, ticket.id),
        { includeWrites: true },
      );
      const live = await tx.doc(LiveDoc, convId);
      const noticeText = `Ticket ${ticket.id} ("${ticket.title}", rev ${ticket.revision}) specification was updated. Call ticket({ action: "read" }) to review the latest requirements.`;
      const noticeData: TicketUpdatedNoticeData = {
        type: "ticket_updated",
        ticketId: ticket.id,
        title: ticket.title,
        revision: ticket.revision,
      };
      const requestId = `eevee.ticket.updated:${ticket.id}:${ticket.revision}`;
      if (live.run !== undefined) {
        await admitNotice(tx, workerConv, {
          content: noticeText,
          data: noticeData,
          requestId,
          whenBusy: "followUp",
          onAbort: "keep",
        });
      } else {
        await admitNoticeWrite(tx, workerConv, {
          content: noticeText,
          data: noticeData,
          requestId,
          timestamp: now,
        });
      }
      settleRemovedNotices(tx, supersededIds, "superseded");
    }
  }, context);

  return readTicketView(host, existing.id, context);
}

export async function deleteProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketId> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (existing.status !== "draft" || existing.execution !== undefined) {
    throw new ProjectError(
      "invalid_action",
      `Cannot delete ticket ${existing.id} (status: ${existing.status}); only draft tickets can be deleted.`,
    );
  }
  return host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    const pos = index.ticketOrder.indexOf(existing.id);
    if (pos < 0) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (ticket.status !== "draft" || ticket.execution !== undefined) {
      throw new ProjectError(
        "invalid_action",
        `Cannot delete ticket ${ticket.id} (status: ${ticket.status}); only draft tickets can be deleted.`,
      );
    }
    const now = host.now?.() ?? Date.now();
    for (const inboxId of index.inboxOrder) {
      const item = await tx.doc(InboxItemDoc, inboxId, null);
      if (item.status === "pending" && item.ticketId === existing.id) {
        item.status = "expired";
        item.updatedAt = now;
      }
    }
    index.ticketOrder.splice(pos, 1);
    await tx.retireDoc(TicketDoc, existing.id);
    return existing.id;
  }, context);
}

export async function startProjectTicket(
  host: ProjectMutationHost,
  deps: StartTicketDeps,
  rawTicketId: string,
  input: StartTicketRequest = {},
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (existing.status !== "draft" || existing.execution !== undefined) {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${existing.id} is already ${existing.status}; only draft tickets can be started.`,
    );
  }

  let effectiveModel: ModelChoice | undefined = deps.defaultModel;
  let resolvedProfileId: string | undefined;

  if (input.profile !== undefined) {
    const resolved = await resolveProfileChoice(deps, input.profile, deps.models);
    resolvedProfileId = resolved.profileId;
    effectiveModel = resolved.model;
  }
  if (input.model !== undefined) {
    if (deps.models.getModel(input.model.provider, input.model.modelId) === undefined) {
      throw new ProjectError(
        "invalid_model",
        `Unknown model ${input.model.provider}/${input.model.modelId}.`,
      );
    }
    effectiveModel = input.model;
  }

  const cwd = resolve(deps.cwd, input.cwd ?? ".");
  await deps.assertReady?.("worker", {
    cwd,
    ...(resolvedProfileId === undefined ? {} : { profile: resolvedProfileId }),
    ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
  });

  const thinkingLevel: ModelThinkingLevel | undefined = effectiveModel?.thinkingLevel;

  await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (!index.ticketOrder.includes(existing.id)) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (ticket.status !== "draft" || ticket.execution !== undefined) {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${ticket.id} is already ${ticket.status}; only draft tickets can be started.`,
      );
    }
    const now = host.now?.() ?? Date.now();
    const briefing = formatWorkerBriefing({
      ticket: {
        id: ticket.id,
        title: ticket.title,
        body: ticket.body,
        todos: ticket.todos,
      },
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    });

    const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const compaction = deps.workerCompaction?.(effectiveModel);
    const workerAgent = buildWorkerAgent({
      snapshot: deps.registry,
      ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      ...(compaction == null ? {} : { compaction }),
      cwd,
      toolPolicy: deps.toolPolicy,
    });
    await configure(tx, conversation.id, workerAgent);
    await tx.appendEntry(UserEntry, conversation.id, {
      model: [{ role: "user", content: briefing, timestamp: now }],
    });

    ticket.status = "open";
    ticket.revision += 1;
    ticket.updatedAt = now;
    ticket.execution = {
      conversationId: conversation.id,
      cwd,
      ...(resolvedProfileId === undefined ? {} : { profile: resolvedProfileId }),
      ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
      epoch: 1,
    };

    index.ticketByConversation[String(conversation.id)] = ticket.id;
    index.pendingStarts.push(ticket.id);
  }, context);

  deps.requestPump?.();
  return readTicketView(host, existing.id, context);
}

export async function sendTicketMessage(
  host: ProjectMutationHost,
  deps: SendTicketDeps,
  rawTicketId: string,
  input: SendTicketInput,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  validateUserInput(input.content);
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (
    existing.status !== "open" ||
    existing.execution === undefined ||
    existing.execution.closedAt !== undefined
  ) {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${existing.id} is ${existing.status} and cannot receive messages.`,
    );
  }

  let resolvedProfile: ResolvedModelProfile | undefined;
  if (input.profile !== undefined) {
    if (deps.models === undefined) {
      throw new ProjectError(
        "invalid_profile",
        "Model catalog is unavailable for profile resolution.",
      );
    }
    resolvedProfile = await resolveProfileChoice(deps, input.profile, deps.models);
  }
  if (input.model !== undefined && deps.models !== undefined) {
    if (deps.models.getModel(input.model.provider, input.model.modelId) === undefined) {
      throw new ProjectError(
        "invalid_model",
        `Unknown model ${input.model.provider}/${input.model.modelId}.`,
      );
    }
  }
  const nextModel: ModelChoice | undefined = input.model ?? resolvedProfile?.model;
  const hasModelChange = input.profile !== undefined || input.model !== undefined;

  const convId = existing.execution.conversationId as ConversationId;
  const conversation = await host.conversation(convId, context);
  if (conversation === undefined) {
    throw new ProjectError(
      "ticket_not_found",
      `Ticket ${existing.id} execution conversation is unavailable.`,
    );
  }

  await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (!index.ticketOrder.includes(existing.id)) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (
      ticket.status !== "open" ||
      ticket.execution === undefined ||
      ticket.execution.closedAt !== undefined ||
      ticket.execution.conversationId !== convId
    ) {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${ticket.id} is ${ticket.status} and cannot receive messages.`,
      );
    }

    const now = host.now?.() ?? Date.now();
    if (hasModelChange && nextModel !== undefined) {
      ticket.execution.model = nextModel;
      if (resolvedProfile !== undefined) {
        ticket.execution.profile = resolvedProfile.profileId;
      } else {
        delete ticket.execution.profile;
      }
      const compaction = deps.workerCompaction?.(nextModel);
      await configure(tx, convId, {
        model: { provider: nextModel.provider, modelId: nextModel.modelId },
        thinkingLevel: nextModel.thinkingLevel ?? null,
        ...(compaction === undefined ? {} : { compaction }),
      });
    }

    const queued = index.pendingStarts.includes(ticket.id);
    const requestField = input.requestId === undefined ? {} : { requestId: input.requestId };

    if (queued) {
      await conversation.admit(tx, {
        ...requestField,
        type: "write",
        entry: {
          kind: UserEntry.kind,
          model: [{ role: "user", content: input.content, timestamp: now }],
        },
      });
    } else {
      const live = await tx.doc(LiveDoc, convId);
      const activeTasks = live.run === undefined ? await countActiveTasksInTx(tx, convId) : 0;
      if (live.run === undefined && activeTasks === 0) {
        ticket.execution.epoch += 1;
      }
      await conversation.admit(tx, {
        ...requestField,
        type: "input",
        content: input.content,
        whenBusy: "steer",
        ...(input.onAbort === undefined ? {} : { onAbort: input.onAbort }),
      });
    }
    ticket.updatedAt = now;
  }, context);

  return readTicketView(host, existing.id, context);
}

export async function pauseProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const view = await readTicketViewByRawId(host, rawTicketId, context);
  if (
    view.ticket.status !== "open" ||
    view.activity !== "running" ||
    view.ticket.execution === undefined
  ) {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${view.ticket.id} cannot be paused (status: ${view.ticket.status}, activity: ${view.activity ?? "none"}).`,
    );
  }
  const conversation = await host.conversation(
    view.ticket.execution.conversationId as ConversationId,
    context,
  );
  if (conversation === undefined) {
    throw new ProjectError(
      "ticket_not_found",
      `Ticket ${view.ticket.id} execution conversation is unavailable.`,
    );
  }
  await conversation.abort(context);
  return readTicketView(host, view.ticket.id, context);
}

export async function retryProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const view = await readTicketViewByRawId(host, rawTicketId, context);
  if (
    view.ticket.status !== "open" ||
    view.activity !== "failed" ||
    view.ticket.execution === undefined
  ) {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${view.ticket.id} cannot be retried (status: ${view.ticket.status}, activity: ${view.activity ?? "none"}).`,
    );
  }
  const convId = view.ticket.execution.conversationId as ConversationId;
  const conversation = await host.conversation(convId, context);
  if (conversation === undefined) {
    throw new ProjectError(
      "ticket_not_found",
      `Ticket ${view.ticket.id} execution conversation is unavailable.`,
    );
  }

  await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (!index.ticketOrder.includes(view.ticket.id)) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${view.ticket.id}`);
    }
    const ticket = await tx.doc(TicketDoc, view.ticket.id, null);
    if (
      ticket.status !== "open" ||
      ticket.execution === undefined ||
      ticket.execution.closedAt !== undefined ||
      ticket.execution.conversationId !== convId
    ) {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${ticket.id} cannot be retried (status: ${ticket.status}).`,
      );
    }

    const live = await tx.doc(LiveDoc, convId);
    const activeTaskCount = await countActiveTasksInTx(tx, convId);
    const activity = deriveTicketActivity({
      ticket,
      pendingStarts: index.pendingStarts,
      live,
      activeTaskCount,
    });
    if (activity !== "failed") {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${ticket.id} cannot be retried (activity: ${activity ?? "none"}).`,
      );
    }

    const now = host.now?.() ?? Date.now();
    const nextEpoch = ticket.execution.epoch + 1;
    ticket.execution.epoch = nextEpoch;
    ticket.updatedAt = now;

    // Modify InboxDoc and InboxItemDocs before admit(); settle removed submissions after admit().
    const removedIds = await collectAndRemoveInboxNotices(tx, ROOT_CONVERSATION_ID, (data) =>
      isStaleExecutionNotice(data, ticket.id, nextEpoch),
    );
    for (const inboxId of index.inboxOrder) {
      const item = await tx.doc(InboxItemDoc, inboxId, null);
      if (item.status === "pending" && item.kind === "failure" && item.ticketId === ticket.id) {
        item.status = "expired";
        item.updatedAt = now;
      }
    }

    try {
      await conversation.admit(tx, { type: "continue" });
    } catch (error) {
      if (error instanceof ConversationBusy) {
        throw new ProjectError("invalid_action", `Ticket ${ticket.id} is already running.`);
      }
      throw error;
    }

    settleRemovedNotices(tx, removedIds, "invalidated");
  }, context);

  return readTicketView(host, view.ticket.id, context);
}

async function closeProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  targetStatus: "done" | "cancelled",
  input: CloseTicketRequest = {},
  deps: CloseTicketDeps = {},
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (existing.status !== "open") {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${existing.id} is ${existing.status}; only open tickets can be ${targetStatus === "done" ? "accepted" : "cancelled"}.`,
    );
  }

  const workerConv =
    existing.execution === undefined
      ? undefined
      : await host.conversation(existing.execution.conversationId as ConversationId, context);

  const committed = await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (!index.ticketOrder.includes(existing.id)) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const ticket = await tx.doc(TicketDoc, existing.id, null);
    if (ticket.status !== "open") {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${ticket.id} is ${ticket.status}; only open tickets can be ${targetStatus === "done" ? "accepted" : "cancelled"}.`,
      );
    }

    const now = host.now?.() ?? Date.now();
    ticket.status = targetStatus;
    ticket.closedAt = now;
    ticket.updatedAt = now;
    ticket.revision += 1;
    if (input.note !== undefined) {
      ticket.note = input.note;
    }

    let shouldAbort = false;
    let convId: ConversationId | undefined;
    if (ticket.execution !== undefined) {
      convId = ticket.execution.conversationId as ConversationId;
      if (ticket.execution.closedAt === undefined) {
        ticket.execution.closedAt = now;
        shouldAbort = true;
      }
    }

    const pendingIdx = index.pendingStarts.indexOf(ticket.id);
    if (pendingIdx >= 0) index.pendingStarts.splice(pendingIdx, 1);

    for (const inboxId of index.inboxOrder) {
      const item = await tx.doc(InboxItemDoc, inboxId, null);
      if (item.status === "pending" && item.ticketId === ticket.id) {
        item.status = "expired";
        item.updatedAt = now;
      }
    }

    await invalidateNoticesInTx(
      tx,
      ROOT_CONVERSATION_ID,
      (data) => isNoticeForTicket(data, ticket.id),
      "invalidated",
      { includeWrites: true },
    );
    if (convId !== undefined) {
      await invalidateNoticesInTx(
        tx,
        convId,
        (data) => isNoticeForTicket(data, ticket.id),
        "invalidated",
        { includeWrites: true },
      );
    }

    return { shouldAbort, convId };
  }, context);

  if (committed.shouldAbort) {
    const conv =
      workerConv ??
      (committed.convId === undefined
        ? undefined
        : await host.conversation(committed.convId, context));
    if (conv !== undefined) {
      await conv.abort(context, { background: true });
    }
  }
  deps.requestPump?.();
  return readTicketView(host, existing.id, context);
}

export function acceptProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  input?: CloseTicketRequest,
  deps?: CloseTicketDeps,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  return closeProjectTicket(host, rawTicketId, "done", input, deps, context);
}

export function cancelProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  input?: CloseTicketRequest,
  deps?: CloseTicketDeps,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  return closeProjectTicket(host, rawTicketId, "cancelled", input, deps, context);
}

export async function forkProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  if (existing.status !== "done" && existing.status !== "cancelled") {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${existing.id} is ${existing.status}; only done or cancelled tickets can be forked.`,
    );
  }

  const forkedId = await host.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (!index.ticketOrder.includes(existing.id)) {
      throw new ProjectError("ticket_not_found", `Unknown ticket ${existing.id}`);
    }
    const source = await tx.doc(TicketDoc, existing.id, null);
    if (source.status !== "done" && source.status !== "cancelled") {
      throw new ProjectError(
        "invalid_action",
        `Ticket ${source.id} is ${source.status}; only done or cancelled tickets can be forked.`,
      );
    }

    const newId = generateTicketId(index.ticketOrder);
    index.ticketOrder.push(newId);
    const now = host.now?.() ?? Date.now();
    const seenTodos = new Set<string>();
    const todos: TicketTodoItem[] = source.todos.map((item) => {
      const id = generateTodoId(seenTodos);
      seenTodos.add(id);
      return { id, content: item.content, status: "pending" };
    });

    const forked = await tx.doc(TicketDoc, newId, null);
    forked.id = newId;
    forked.title = source.title;
    forked.body = source.body;
    forked.todos = todos;
    forked.status = "draft";
    forked.revision = 1;
    forked.sourceTicketId = source.id;
    forked.createdAt = now;
    forked.updatedAt = now;
    return newId;
  }, context);

  return readTicketView(host, forkedId, context);
}
