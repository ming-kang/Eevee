import { resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type CompactionSettings,
  ConversationBusy,
  type ConversationHandle,
  type ConversationId,
  configure,
  type InputSubmissionDraft,
  LiveDoc,
  type RegistrySnapshot,
  ROOT_CONVERSATION_ID,
  UserEntry,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import type {
  CloseTicketRequest,
  StartTicketRequest,
  TicketActivity,
  TicketView,
} from "@eevee/protocol";
import {
  resolveTicketDoc,
  type TicketDocState,
  type TicketExecution,
  type TicketId,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { formatWorkerBriefing } from "./format.ts";
import { expirePendingInboxInTx } from "./inbox-ops.ts";
import {
  collectAndRemoveInboxNotices,
  invalidateTicketNoticesInTx,
  isStaleExecutionNotice,
  settleRemovedNotices,
} from "./notice.ts";
import { buildWorkerAgent, type ToolPolicy } from "./roles.ts";
import { countActiveTasksInTx } from "./task-ops.ts";
import {
  assertDraftTicket,
  mutateTicketInTx,
  type ProjectMutationHost,
  readTicketViewByRawId,
  validateUserInput,
} from "./ticket-ops.ts";
import { type ModelProfileResolver, resolveTicketModelChoice } from "./ticket-profile.ts";
import { deriveTicketActivity, readTicketView } from "./views.ts";

export type AssertReadyFn = (
  target: "router" | "worker",
  options?: {
    readonly cwd?: string;
    readonly profile?: string;
    readonly model?: ModelChoice;
  },
) => void | Promise<void>;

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

async function requireTicketConversation(
  host: ProjectMutationHost,
  ticketId: TicketId,
  convId: ConversationId,
  context: Context,
): Promise<ConversationHandle> {
  const conversation = await host.conversation(convId, context);
  if (conversation === undefined) {
    throw new ProjectError(
      "ticket_not_found",
      `Ticket ${ticketId} execution conversation is unavailable.`,
    );
  }
  return conversation;
}

function assertOpenExecution(
  ticket: TicketDocState,
  errorMessage: string,
  expectedConvId?: ConversationId,
): TicketExecution {
  if (
    ticket.status !== "open" ||
    ticket.execution === undefined ||
    ticket.execution.closedAt !== undefined ||
    (expectedConvId !== undefined && ticket.execution.conversationId !== expectedConvId)
  ) {
    throw new ProjectError("invalid_action", errorMessage);
  }
  return ticket.execution;
}

function assertTicketActivity(
  view: TicketView,
  expected: TicketActivity,
  verb: "paused" | "retried",
): TicketExecution {
  if (
    view.ticket.status !== "open" ||
    view.activity !== expected ||
    view.ticket.execution === undefined
  ) {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${view.ticket.id} cannot be ${verb} (status: ${view.ticket.status}, activity: ${view.activity ?? "none"}).`,
    );
  }
  return view.ticket.execution;
}

function assertOpenForClose(
  ticket: Readonly<TicketDocState>,
  targetStatus: "done" | "cancelled",
): void {
  if (ticket.status !== "open") {
    throw new ProjectError(
      "invalid_action",
      `Ticket ${ticket.id} is ${ticket.status}; only open tickets can be ${targetStatus === "done" ? "accepted" : "cancelled"}.`,
    );
  }
}

export async function startProjectTicket(
  host: ProjectMutationHost,
  deps: StartTicketDeps,
  rawTicketId: string,
  input: StartTicketRequest = {},
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const existing = await resolveTicketDoc(host, rawTicketId, context);
  assertDraftTicket(existing, "start");

  const resolved = await resolveTicketModelChoice({
    resolver: deps,
    models: deps.models,
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(deps.defaultModel === undefined ? {} : { defaultModel: deps.defaultModel }),
  });

  const cwd = resolve(deps.cwd, input.cwd ?? ".");
  await deps.assertReady?.("worker", {
    cwd,
    ...(resolved.profileId === undefined ? {} : { profile: resolved.profileId }),
    ...(resolved.model === undefined ? {} : { model: resolved.model }),
  });

  const thinkingLevel: ModelThinkingLevel | undefined = resolved.model?.thinkingLevel;

  await mutateTicketInTx(
    host,
    existing.id,
    async ({ tx, index, ticket, now }) => {
      assertDraftTicket(ticket, "start");
      const briefing = formatWorkerBriefing({
        ticket,
        ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      });

      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const compaction = deps.workerCompaction?.(resolved.model);
      const workerAgent = buildWorkerAgent({
        snapshot: deps.registry,
        ...(resolved.model === undefined ? {} : { model: resolved.model }),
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
        ...(resolved.profileId === undefined ? {} : { profile: resolved.profileId }),
        ...(resolved.model === undefined ? {} : { model: resolved.model }),
        epoch: 1,
      };
      index.ticketByConversation[String(conversation.id)] = ticket.id;
      index.pendingStarts.push(ticket.id);
    },
    context,
  );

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
  const existingExec = assertOpenExecution(
    existing,
    `Ticket ${existing.id} is ${existing.status} and cannot receive messages.`,
  );

  const resolved = await resolveTicketModelChoice({
    resolver: deps,
    ...(deps.models === undefined ? {} : { models: deps.models }),
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    ...(input.model === undefined ? {} : { model: input.model }),
  });

  const convId = existingExec.conversationId as ConversationId;
  const conversation = await requireTicketConversation(host, existing.id, convId, context);

  await mutateTicketInTx(
    host,
    existing.id,
    async ({ tx, index, ticket, now }) => {
      const execution = assertOpenExecution(
        ticket,
        `Ticket ${ticket.id} is ${ticket.status} and cannot receive messages.`,
        convId,
      );

      if (resolved.hasChange && resolved.model !== undefined) {
        execution.model = resolved.model;
        if (resolved.profileId !== undefined) execution.profile = resolved.profileId;
        else delete execution.profile;
        const compaction = deps.workerCompaction?.(resolved.model);
        await configure(tx, convId, {
          model: { provider: resolved.model.provider, modelId: resolved.model.modelId },
          thinkingLevel: resolved.model.thinkingLevel ?? null,
          ...(compaction === undefined ? {} : { compaction }),
        });
      }

      const requestField = input.requestId === undefined ? {} : { requestId: input.requestId };
      if (index.pendingStarts.includes(ticket.id)) {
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
        if (live.run === undefined && activeTasks === 0) execution.epoch += 1;
        await conversation.admit(tx, {
          ...requestField,
          type: "input",
          content: input.content,
          whenBusy: "steer",
          ...(input.onAbort === undefined ? {} : { onAbort: input.onAbort }),
        });
      }
      ticket.updatedAt = now;
    },
    context,
  );

  return readTicketView(host, existing.id, context);
}

export async function pauseProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const view = await readTicketViewByRawId(host, rawTicketId, context);
  const execution = assertTicketActivity(view, "running", "paused");
  const conversation = await requireTicketConversation(
    host,
    view.ticket.id,
    execution.conversationId as ConversationId,
    context,
  );
  await conversation.abort(context);
  return readTicketView(host, view.ticket.id, context);
}

export async function retryProjectTicket(
  host: ProjectMutationHost,
  rawTicketId: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<TicketView> {
  const view = await readTicketViewByRawId(host, rawTicketId, context);
  const existingExec = assertTicketActivity(view, "failed", "retried");
  const convId = existingExec.conversationId as ConversationId;
  const conversation = await requireTicketConversation(host, view.ticket.id, convId, context);

  await mutateTicketInTx(
    host,
    view.ticket.id,
    async ({ tx, index, ticket, now }) => {
      const execution = assertOpenExecution(
        ticket,
        `Ticket ${ticket.id} cannot be retried (status: ${ticket.status}).`,
        convId,
      );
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

      execution.epoch += 1;
      ticket.updatedAt = now;

      // Modify InboxDoc and InboxItemDocs before admit(); settle removed submissions after admit().
      const removedIds = await collectAndRemoveInboxNotices(tx, ROOT_CONVERSATION_ID, (data) =>
        isStaleExecutionNotice(data, ticket.id, execution.epoch),
      );
      await expirePendingInboxInTx(tx, index, ticket.id, now, "failure");

      try {
        await conversation.admit(tx, { type: "continue" });
      } catch (error) {
        if (error instanceof ConversationBusy) {
          throw new ProjectError("invalid_action", `Ticket ${ticket.id} is already running.`);
        }
        throw error;
      }

      settleRemovedNotices(tx, removedIds, "invalidated");
    },
    context,
  );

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
  assertOpenForClose(existing, targetStatus);

  const workerConv =
    existing.execution === undefined
      ? undefined
      : await host.conversation(existing.execution.conversationId as ConversationId, context);

  const committed = await mutateTicketInTx(
    host,
    existing.id,
    async ({ tx, index, ticket, now }) => {
      assertOpenForClose(ticket, targetStatus);

      ticket.status = targetStatus;
      ticket.closedAt = now;
      ticket.updatedAt = now;
      ticket.revision += 1;
      if (input.note !== undefined) ticket.note = input.note;

      const convId = ticket.execution?.conversationId as ConversationId | undefined;
      const shouldAbort = ticket.execution !== undefined && ticket.execution.closedAt === undefined;
      if (shouldAbort && ticket.execution !== undefined) ticket.execution.closedAt = now;

      const pendingIdx = index.pendingStarts.indexOf(ticket.id);
      if (pendingIdx >= 0) index.pendingStarts.splice(pendingIdx, 1);

      await expirePendingInboxInTx(tx, index, ticket.id, now);
      await invalidateTicketNoticesInTx(tx, ticket.id, convId);
      return { shouldAbort, convId };
    },
    context,
  );

  if (committed.shouldAbort) {
    const conv =
      workerConv ??
      (committed.convId === undefined
        ? undefined
        : await host.conversation(committed.convId, context));
    await conv?.abort(context, { background: true });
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
