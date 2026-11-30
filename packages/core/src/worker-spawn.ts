import { resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  type CompactionSettings,
  configure,
  type RegistrySnapshot,
  UserEntry,
} from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import {
  generateTicketId,
  generateWorkerId,
  ProjectBoardDoc,
  TicketDoc,
  type TicketId,
  type TicketTodoItem,
  WorkerDoc,
  type WorkerDocState,
  type WorkerId,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import {
  buildWorkerAgent,
  type ModelProfileEntry,
  parseModelSpec,
  type ToolPolicy,
} from "./roles.ts";
import { resolveTicketDoc, type TicketMutationHost } from "./ticket-ops.ts";
import { formatWorkerBriefing } from "./views.ts";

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

export type SpawnWorkerDeps = ModelProfileResolver & {
  readonly cwd: string;
  readonly models: Models;
  readonly registry: RegistrySnapshot;
  readonly defaultModel?: ModelChoice;
  readonly workerCompaction?: (
    model: ModelChoice | undefined,
  ) => CompactionSettings | null | undefined;
  readonly toolPolicy?: ToolPolicy;
};

export type SpawnWorkerInput = {
  readonly ticketId?: string;
  readonly title?: string;
  readonly body?: string;
  readonly todos?: readonly TicketTodoItem[];
  readonly name?: string;
  readonly prompt?: string;
  readonly cwd?: string;
  readonly profile?: string;
};

export type SpawnWorkerResult = {
  readonly workerId: WorkerId;
  readonly ticketId: TicketId;
  readonly conversationId: WorkerDocState["conversationId"];
  readonly name: string;
  readonly cwd: string;
  readonly profile?: string;
  readonly status: "queued";
};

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

function deriveTitleFromPrompt(prompt: string | undefined): string | undefined {
  if (prompt === undefined) return undefined;
  for (const rawLine of prompt.split(/\r?\n/)) {
    const cleaned = rawLine
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length === 0) continue;
    return cleaned.length <= 72 ? cleaned : `${cleaned.slice(0, 71).trimEnd()}…`;
  }
  return undefined;
}

export async function spawnProjectWorker(
  host: TicketMutationHost,
  deps: SpawnWorkerDeps,
  input: SpawnWorkerInput,
  context: Context = BACKGROUND_CONTEXT,
): Promise<SpawnWorkerResult> {
  let effectiveModel: ModelChoice | undefined = deps.defaultModel;
  let resolvedProfileId: string | undefined;

  if (input.profile !== undefined) {
    const resolved = await resolveProfileChoice(deps, input.profile, deps.models);
    resolvedProfileId = resolved.profileId;
    effectiveModel = resolved.model;
  }

  let existingDraftId: TicketId | undefined;
  let resolvedInlineTitle = "";
  if (input.ticketId !== undefined && input.ticketId.trim() !== "") {
    const existingTicket = await resolveTicketDoc(host, input.ticketId, context);
    if (existingTicket.status !== "draft" || existingTicket.workerId !== undefined) {
      throw new ProjectError(
        "ticket_already_started",
        `Ticket ${existingTicket.id} is already ${existingTicket.status}${existingTicket.workerId === undefined ? "" : ` (assigned to ${existingTicket.workerId})`}; each Ticket can only be assigned to one Worker.`,
      );
    }
    existingDraftId = existingTicket.id;
  } else {
    const candidateTitle =
      (input.title ?? input.name)?.trim() || deriveTitleFromPrompt(input.prompt);
    if (candidateTitle === undefined || candidateTitle === "") {
      throw new ProjectError(
        "invalid_ticket",
        "spawn requires ticketId, title, name, or a non-empty prompt.",
      );
    }
    resolvedInlineTitle = candidateTitle;
  }

  const cwd = resolve(deps.cwd, input.cwd ?? ".");
  const thinkingLevel: ModelThinkingLevel | undefined = effectiveModel?.thinkingLevel;

  return host.commit(async (tx) => {
    const board = await tx.doc(ProjectBoardDoc);
    const now = host.now?.() ?? Date.now();
    const workerId = generateWorkerId(board.workerOrder);

    let ticketId: TicketId;
    let ticketTitle: string;
    let ticketBody: string;
    let ticketTodos: { content: string; status: "pending" | "in_progress" | "completed" }[];

    if (existingDraftId !== undefined) {
      if (!board.ticketOrder.includes(existingDraftId)) {
        throw new ProjectError("ticket_not_found", `Unknown ticket ${existingDraftId}.`);
      }
      const ticket = await tx.doc(TicketDoc, existingDraftId, null);
      if (ticket.status !== "draft" || ticket.workerId !== undefined) {
        throw new ProjectError(
          "ticket_already_started",
          `Ticket ${ticket.id} is already ${ticket.status}${ticket.workerId === undefined ? "" : ` (assigned to ${ticket.workerId})`}; each Ticket can only be assigned to one Worker.`,
        );
      }
      if (input.title !== undefined && input.title.trim() !== "") {
        ticket.title = input.title.trim();
      }
      if (input.body !== undefined) {
        ticket.body = input.body;
      }
      if (input.todos !== undefined) {
        ticket.todos = input.todos.map((item) => ({
          content: item.content,
          status: item.status,
        }));
      }
      ticket.status = "open";
      ticket.workerId = workerId;
      ticket.updatedAt = now;

      ticketId = ticket.id;
      ticketTitle = ticket.title;
      ticketBody = ticket.body;
      ticketTodos = ticket.todos;
    } else {
      ticketId = generateTicketId(board.ticketOrder);
      board.ticketOrder.push(ticketId);
      const ticket = await tx.doc(TicketDoc, ticketId, null);
      ticket.id = ticketId;
      ticket.title = resolvedInlineTitle;
      ticket.body = input.body ?? "";
      ticket.todos = (input.todos ?? []).map((item) => ({
        content: item.content,
        status: item.status,
      }));
      ticket.status = "open";
      ticket.workerId = workerId;
      ticket.createdAt = now;
      ticket.updatedAt = now;

      ticketTitle = ticket.title;
      ticketBody = ticket.body;
      ticketTodos = ticket.todos;
    }

    const workerName = (input.name ?? ticketTitle).trim() || ticketTitle;
    const briefing = formatWorkerBriefing({
      ticket: {
        id: ticketId,
        title: ticketTitle,
        body: ticketBody,
        todos: ticketTodos,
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

    board.workerOrder.push(workerId);
    board.workerByConversation ??= {};
    board.workerByConversation[String(conversation.id)] = workerId;
    const worker = await tx.doc(WorkerDoc, workerId, null);
    worker.id = workerId;
    worker.ticketId = ticketId;
    worker.name = workerName;
    worker.cwd = cwd;
    worker.conversationId = conversation.id;
    if (resolvedProfileId !== undefined) worker.profile = resolvedProfileId;
    if (effectiveModel !== undefined) worker.model = effectiveModel;
    worker.createdAt = now;

    board.pendingStarts.push({
      workerId,
      requestId: `eevee.worker.start:${workerId}`,
    });

    return {
      workerId,
      ticketId,
      conversationId: conversation.id,
      name: workerName,
      cwd,
      ...(resolvedProfileId === undefined ? {} : { profile: resolvedProfileId }),
      status: "queued" as const,
    };
  }, context);
}
