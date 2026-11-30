import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  type CompactionSettings,
  type Conversation,
  configure,
  type DocumentReader,
  type Harness,
  type InputSubmissionDraft,
  type Submission,
  type SubmissionDraft,
  type SubmissionId,
  type Tx,
  UserEntry,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { ModelChoice, WhenBusy } from "@eevee/protocol";
import {
  ProjectBoardDoc,
  readBoard,
  readTicket,
  readTickets,
  readWorker,
  readWorkers,
  resolveWorkerId,
  resolveWorkerOrTicketTarget,
  TicketDoc,
  type TicketDocState,
  type TicketId,
  WorkerDoc,
  type WorkerDocState,
  type WorkerId,
  type WorkerRecord,
  type WorkerStatus,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { resolveWorkerStatus } from "./status.ts";
import type { TicketMutationHost } from "./ticket-ops.ts";
import {
  type ModelProfileResolver,
  type ResolvedModelProfile,
  resolveProfileChoice,
} from "./worker-spawn.ts";

export * from "./ticket-ops.ts";
export * from "./worker-spawn.ts";

export type ProjectTarget = "router" | WorkerId;
export type WorkerMutationHost = TicketMutationHost;

export type SendWorkerMessageDeps = ModelProfileResolver & {
  readonly models?: Models;
  readonly workerCompaction?: (
    model: ModelChoice | undefined,
  ) => CompactionSettings | null | undefined;
};

export type SendWorkerMessageInput = {
  readonly target: string;
  readonly message: string;
  readonly whenBusy?: "followUp" | "steer";
  readonly profile?: string;
  readonly requestId?: string;
};

export type SendWorkerMessageResult = {
  readonly workerId: WorkerId;
  readonly ticketId: TicketId;
  readonly submissionId: SubmissionId;
  readonly queued: boolean;
};

export type InterruptWorkerResult = {
  readonly workerId: WorkerId;
  readonly ticketId: TicketId;
  readonly status: WorkerStatus;
};

export async function resolveWorkerDoc(
  reader: DocumentReader,
  rawWorkerId: string,
  context: Context,
): Promise<WorkerDocState> {
  const direct = await readWorker(reader, rawWorkerId as WorkerId, context);
  if (direct !== undefined && direct.conversationId !== 0) return direct;
  const board = await readBoard(reader, context);
  if (board !== undefined) {
    const res = resolveWorkerId(board.workerOrder, rawWorkerId);
    if (res.kind === "ambiguous") {
      throw new ProjectError(
        "worker_ambiguous",
        `Ambiguous worker id "${rawWorkerId}"; matches: ${res.matches.join(", ")}.`,
      );
    }
    if (res.kind === "match") {
      const matched = await readWorker(reader, res.item, context);
      if (matched !== undefined) return matched;
    }
  }
  throw new ProjectError("worker_not_found", `Unknown worker ${rawWorkerId}`);
}

export async function resolveWorkerTarget(
  reader: DocumentReader,
  rawTarget: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<{ readonly worker: WorkerDocState; readonly ticket?: TicketDocState }> {
  const board = await readBoard(reader, context);
  const [workers, tickets] = await Promise.all([
    readWorkers(reader, context, board),
    readTickets(reader, context, board),
  ]);
  const res = resolveWorkerOrTicketTarget(workers, tickets, rawTarget);
  if (res.kind === "match") {
    return { worker: res.worker, ...(res.ticket === undefined ? {} : { ticket: res.ticket }) };
  }
  if (res.kind === "ambiguous") {
    const code = res.message.startsWith("Ambiguous ticket")
      ? "ticket_ambiguous"
      : "worker_ambiguous";
    throw new ProjectError(code, res.message);
  }
  if (res.kind === "no_worker") {
    throw new ProjectError("worker_not_found", res.message);
  }
  const code = res.message.startsWith("Unknown ticket") ? "ticket_not_found" : "worker_not_found";
  throw new ProjectError(code, res.message);
}

export async function resolveTargetConversation(
  harness: Harness,
  root: Conversation,
  target: ProjectTarget,
  context: Context,
): Promise<Conversation> {
  if (target === "router") return root;
  const worker = await resolveWorkerDoc(harness, target, context);
  const conversation = await harness.conversation(worker.conversationId, context);
  if (conversation === undefined) {
    throw new ProjectError("worker_not_found", `Worker ${worker.id} has no conversation`);
  }
  return conversation;
}

export type WorkerMessageSubmissionInput = {
  readonly queued: boolean;
  readonly whenBusy?: WhenBusy;
  readonly onAbort?: InputSubmissionDraft["onAbort"];
  readonly requestId?: string;
  readonly timestamp?: number;
} & (
  | { readonly text: string; readonly content?: never }
  | { readonly content: UserInput; readonly text?: never }
);

export function buildWorkerMessageSubmission(input: WorkerMessageSubmissionInput): SubmissionDraft {
  const content: UserInput = input.content ?? input.text;
  const request = input.requestId === undefined ? {} : { requestId: input.requestId };
  if (input.queued) {
    return {
      ...request,
      type: "write",
      entry: {
        kind: UserEntry.kind,
        model: [{ role: "user", content, timestamp: input.timestamp ?? Date.now() }],
      },
    };
  }
  return {
    ...request,
    type: "input",
    content,
    whenBusy: input.whenBusy ?? "followUp",
    ...(input.onAbort === undefined ? {} : { onAbort: input.onAbort }),
  };
}

async function admitWorkerSubmission(
  host: WorkerMutationHost,
  worker: WorkerDocState,
  knownTicket: TicketDocState | undefined,
  context: Context,
  buildSubmission: (input: { readonly queued: boolean }) => SubmissionDraft,
  afterAdmit?: (tx: Tx, currentWorker: WorkerDocState) => void | Promise<void>,
): Promise<SendWorkerMessageResult> {
  const resolvedId = worker.id;
  if (worker.closedAt !== undefined) {
    throw new ProjectError("worker_closed", `Worker ${resolvedId} is closed.`);
  }
  const ticket = knownTicket ?? (await readTicket(host, worker.ticketId, context));
  if (ticket !== undefined && (ticket.status === "done" || ticket.status === "cancelled")) {
    throw new ProjectError(
      "ticket_already_closed",
      `Ticket ${ticket.id} is already ${ticket.status}.`,
    );
  }
  const conversation = await host.conversation(worker.conversationId, context);
  if (conversation === undefined) {
    throw new ProjectError("worker_not_found", `Worker ${resolvedId} conversation is unavailable.`);
  }
  return host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    if (!board.workerOrder.includes(resolvedId)) {
      throw new ProjectError("worker_not_found", `Unknown worker ${resolvedId}.`);
    }
    const current = await tx.doc(WorkerDoc, resolvedId, null);
    if (current.conversationId !== worker.conversationId) {
      throw new ProjectError("worker_not_found", `Unknown worker ${resolvedId}.`);
    }
    if (current.closedAt !== undefined) {
      throw new ProjectError("worker_closed", `Worker ${resolvedId} is closed.`);
    }
    if (board.ticketOrder.includes(current.ticketId)) {
      const currentTicket = await tx.doc(TicketDoc, current.ticketId, null);
      if (currentTicket.status === "done" || currentTicket.status === "cancelled") {
        throw new ProjectError(
          "ticket_already_closed",
          `Ticket ${currentTicket.id} is already ${currentTicket.status}.`,
        );
      }
    }
    const queued = board.pendingStarts.some((start) => start.workerId === resolvedId);
    const submissionId = await conversation.admit(tx, buildSubmission({ queued }));
    if (afterAdmit !== undefined) {
      await afterAdmit(tx, current);
    }
    return {
      workerId: resolvedId,
      ticketId: current.ticketId,
      submissionId,
      queued,
    };
  }, context);
}

export async function commitWorkerSubmission(
  harness: Harness,
  workerId: WorkerId,
  context: Context,
  buildSubmission: (input: { readonly queued: boolean }) => SubmissionDraft,
): Promise<Submission> {
  const worker = await resolveWorkerDoc(harness, workerId, context);
  const { submissionId } = await admitWorkerSubmission(
    harness,
    worker,
    undefined,
    context,
    buildSubmission,
  );
  const submission = await harness.submission(submissionId, context);
  if (submission === undefined) throw new Error(`Submission ${submissionId} does not exist`);
  return submission;
}

export async function sendWorkerMessage(
  host: WorkerMutationHost,
  input: SendWorkerMessageInput,
  deps: SendWorkerMessageDeps = {},
  context: Context = BACKGROUND_CONTEXT,
): Promise<SendWorkerMessageResult> {
  if (input.message.trim() === "") {
    throw new ProjectError("invalid_message", "message is required when sending to a Worker.");
  }
  const { worker, ticket } = await resolveWorkerTarget(host, input.target, context);
  if (worker.closedAt !== undefined) {
    throw new ProjectError("worker_closed", `Worker ${worker.id} is closed.`);
  }
  if (ticket !== undefined && (ticket.status === "done" || ticket.status === "cancelled")) {
    throw new ProjectError(
      "ticket_already_closed",
      `Ticket ${ticket.id} is already ${ticket.status}.`,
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

  return admitWorkerSubmission(
    host,
    worker,
    ticket,
    context,
    ({ queued }) =>
      buildWorkerMessageSubmission({
        queued,
        text: input.message,
        whenBusy: input.whenBusy ?? "followUp",
        onAbort: "keep",
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        timestamp: host.now?.() ?? Date.now(),
      }),
    resolvedProfile === undefined
      ? undefined
      : async (tx, currentWorker) => {
          currentWorker.profile = resolvedProfile.profileId;
          currentWorker.model = resolvedProfile.model;
          const compaction = deps.workerCompaction?.(resolvedProfile.model);
          await configure(tx, currentWorker.conversationId, {
            model: {
              provider: resolvedProfile.model.provider,
              modelId: resolvedProfile.model.modelId,
            },
            thinkingLevel: resolvedProfile.model.thinkingLevel ?? null,
            ...(compaction === undefined ? {} : { compaction }),
          });
        },
  );
}

export async function interruptProjectWorker(
  host: WorkerMutationHost,
  rawTarget: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<InterruptWorkerResult> {
  const { worker: existing } = await resolveWorkerTarget(host, rawTarget, context);
  const workerId = existing.id;
  if (existing.closedAt !== undefined) {
    throw new ProjectError("worker_closed", `Worker ${workerId} is already closed.`);
  }
  const workerConv = await host.conversation(existing.conversationId, context);
  if (workerConv === undefined) {
    throw new ProjectError("worker_not_found", `Worker ${workerId} conversation is unavailable.`);
  }
  await workerConv.abort(context);
  const [board, refreshed] = await Promise.all([
    readBoard(host, context),
    readWorker(host, workerId, context),
  ]);
  const pendingIds = board?.pendingStarts.map((start) => start.workerId) ?? [];
  const status =
    refreshed === undefined
      ? "closed"
      : await resolveWorkerStatus(host, refreshed, pendingIds, context);
  return {
    workerId,
    ticketId: existing.ticketId,
    status,
  };
}

export type UpdateWorkerModelDeps = {
  readonly models?: Models;
  readonly defaultModel?: ModelChoice;
  readonly workerCompaction?: (
    model: ModelChoice | undefined,
  ) => CompactionSettings | null | undefined;
};

export async function updateProjectWorkerModel(
  host: WorkerMutationHost,
  rawTarget: string,
  model: ModelChoice | undefined,
  deps: UpdateWorkerModelDeps = {},
  context: Context = BACKGROUND_CONTEXT,
): Promise<WorkerRecord> {
  const { worker: existing } = await resolveWorkerTarget(host, rawTarget, context);
  if (existing.closedAt !== undefined) {
    throw new ProjectError("worker_closed", `Worker ${existing.id} is already closed.`);
  }
  if (model !== undefined && deps.models !== undefined) {
    if (deps.models.getModel(model.provider, model.modelId) === undefined) {
      throw new ProjectError("invalid_model", `Unknown model ${model.provider}/${model.modelId}.`);
    }
  }
  const effectiveModel = model ?? deps.defaultModel;
  const compaction = deps.workerCompaction?.(effectiveModel);
  await host.commit(async (tx) => {
    const worker = await tx.doc(WorkerDoc, existing.id, null);
    if (worker.closedAt !== undefined) {
      throw new ProjectError("worker_closed", `Worker ${existing.id} is already closed.`);
    }
    if (model === undefined) {
      delete worker.model;
    } else {
      worker.model = model;
    }
    delete worker.profile;
    await configure(tx, worker.conversationId, {
      model:
        effectiveModel === undefined
          ? null
          : { provider: effectiveModel.provider, modelId: effectiveModel.modelId },
      thinkingLevel: effectiveModel?.thinkingLevel ?? null,
      ...(compaction === undefined ? {} : { compaction }),
    });
  }, context);
  const [board, refreshed] = await Promise.all([
    readBoard(host, context),
    readWorker(host, existing.id, context),
  ]);
  if (refreshed === undefined) {
    throw new ProjectError("worker_not_found", `Unknown worker ${existing.id}`);
  }
  const pendingIds = board?.pendingStarts.map((start) => start.workerId) ?? [];
  return {
    ...refreshed,
    status: await resolveWorkerStatus(host, refreshed, pendingIds, context),
  };
}

export async function closeProjectWorker(
  host: WorkerMutationHost,
  rawTarget: string,
  context: Context = BACKGROUND_CONTEXT,
): Promise<WorkerRecord> {
  const { worker: existing } = await resolveWorkerTarget(host, rawTarget, context);
  const now = host.now?.() ?? Date.now();
  let shouldAbort = false;
  await host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    const worker = await tx.doc(WorkerDoc, existing.id, null);
    if (worker.closedAt === undefined) {
      worker.closedAt = now;
      shouldAbort = true;
    }
    const kept = board.pendingStarts.filter((start) => start.workerId !== existing.id);
    board.pendingStarts.splice(0, board.pendingStarts.length, ...kept);
  }, context);
  if (shouldAbort) {
    const workerConv = await host.conversation(existing.conversationId, context);
    await workerConv?.abort(context);
  }
  const [board, refreshed] = await Promise.all([
    readBoard(host, context),
    readWorker(host, existing.id, context),
  ]);
  if (refreshed === undefined) {
    throw new ProjectError("worker_not_found", `Unknown worker ${existing.id}`);
  }
  const pendingIds = board?.pendingStarts.map((start) => start.workerId) ?? [];
  return {
    ...refreshed,
    status: await resolveWorkerStatus(host, refreshed, pendingIds, context),
  };
}

export async function listProjectWorkers(
  harness: Harness,
  context: Context = BACKGROUND_CONTEXT,
): Promise<WorkerRecord[]> {
  const board = await readBoard(harness, context);
  const workers = await readWorkers(harness, context, board);
  const pendingWorkerIds = board?.pendingStarts.map((start) => start.workerId) ?? [];
  return Promise.all(
    workers.map(async (worker) => ({
      ...worker,
      status: await resolveWorkerStatus(harness, worker, pendingWorkerIds, context),
    })),
  );
}
