import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  type AgentChange,
  AgentDoc,
  type AgentState,
  type CompactionSettings,
  type Conversation,
  type ConversationId,
  type Harness,
} from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import { deepEqualJson, effectiveContextTokens } from "@eevee/protocol";
import type { StoredWorker } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { historyBudget } from "./memory/view.ts";
import { defaultWorkerModel, type ProjectConfig } from "./project-config.ts";
import { type RoleSelection, roleTools } from "./roles.ts";
import { activeTickets } from "./ticket-store.ts";
import { hasActiveRun } from "./ticket-workers.ts";

function sameToolNames(
  current: readonly string[],
  desired: readonly { readonly name: string }[],
): boolean {
  const currentNames = new Set(current);
  const desiredNames = new Set(desired.map((tool) => tool.name));
  return (
    currentNames.size === desiredNames.size &&
    [...currentNames].every((name) => desiredNames.has(name))
  );
}

function hasModelToolsRemoveFilter(state: Readonly<AgentState> | undefined): boolean {
  const filter = state?.modelTools;
  return filter !== undefined && !Array.isArray(filter) && Object.hasOwn(filter, "remove");
}

function roleToolFilterChanges(
  desired: ReturnType<typeof roleTools>,
  state: Readonly<AgentState> | undefined,
) {
  const currentTools = state?.tools;
  const toolsUnchanged =
    desired.tools === null
      ? currentTools === undefined ||
        (!Array.isArray(currentTools) && currentTools.remove.length === 0)
      : currentTools !== undefined &&
        !Array.isArray(currentTools) &&
        sameToolNames(currentTools.remove, desired.tools.remove);

  let modelTools: AgentChange["modelTools"];
  const currentModelTools = state?.modelTools;
  const discovered =
    currentModelTools !== undefined && !Array.isArray(currentModelTools)
      ? (currentModelTools.add ?? [])
      : [];
  const add = discovered.flatMap((name) => desired.registered.get(name) ?? []);
  if (desired.modelTools === null) {
    modelTools = hasModelToolsRemoveFilter(state) ? (add.length > 0 ? { add } : null) : undefined;
  } else {
    const modelToolsUnchanged =
      hasModelToolsRemoveFilter(state) &&
      currentModelTools !== undefined &&
      !Array.isArray(currentModelTools) &&
      sameToolNames(currentModelTools.remove ?? [], desired.modelTools.remove);
    modelTools = modelToolsUnchanged ? undefined : { ...desired.modelTools, add };
  }
  return {
    tools: toolsUnchanged ? undefined : desired.tools,
    modelTools,
  };
}

type RoleSettings = Pick<
  AgentChange,
  "cwd" | "model" | "thinkingLevel" | "compaction" | "instructions"
>;

function changed<T>(current: T | undefined, target: T | null | undefined) {
  if (target === undefined || deepEqualJson(current, target ?? undefined)) return undefined;
  return target;
}

async function configureConversation(
  harness: Harness,
  conversation: Conversation,
  context: Context,
  desired: ReturnType<typeof roleTools>,
  settings: RoleSettings,
): Promise<void> {
  const state = await harness.snapshot(AgentDoc, conversation.id, context);
  const extensions = desired.extensions.map((extension) => extension.name);
  const change: AgentChange = {
    extensions: deepEqualJson(state?.extensions, extensions) ? undefined : desired.extensions,
    ...roleToolFilterChanges(desired, state),
    cwd: changed(state?.cwd, settings.cwd),
    model: changed(state?.model, settings.model),
    thinkingLevel: changed(state?.thinkingLevel, settings.thinkingLevel),
    compaction: changed(state?.compaction, settings.compaction),
    instructions: changed(state?.instructions, settings.instructions),
  };
  if (Object.values(change).some((value) => value !== undefined))
    await conversation.configure(change, context);
}

type RoleConfig = {
  readonly config: ProjectConfig;
  readonly models: Models;
  readonly settingsCompaction?: CompactionSettings;
};

export function workerCompaction(
  { config, models, settingsCompaction }: RoleConfig,
  model: ModelChoice | undefined,
) {
  return resolveWorkerCompactionSettings({
    models,
    model: model ?? defaultWorkerModel(config),
    workerContextTokens: config.limits.workerContextTokens,
    settingsCompaction,
  });
}

export async function reconcileRoles(
  harness: Harness,
  target: RoleConfig & RoleSelection,
  context: Context,
  root?: Conversation,
  openingWorkers?: readonly StoredWorker[],
): Promise<Conversation> {
  const { config, models, settingsCompaction } = target;
  const model = config.modelSlots?.router;
  const router = roleTools("router", target);
  const settings: RoleSettings = {
    cwd: config.workspaces[0],
    ...(config.modelSlots !== undefined && {
      model: model ? { provider: model.provider, modelId: model.modelId } : null,
      thinkingLevel: model?.thinkingLevel ?? null,
    }),
    compaction: resolveRouterCompactionSettings({
      models,
      model,
      routerContextTokens: config.limits.routerContextTokens,
      settingsCompaction,
    }),
    instructions: null,
  };
  const conversation =
    root ??
    (await harness.root(context, {
      agent: {
        ...settings,
        extensions: router.extensions,
        tools: router.tools,
        modelTools: router.modelTools,
      },
    }));
  await configureConversation(harness, conversation, context, router, settings);
  const workers =
    openingWorkers ??
    (await activeTickets(harness, context)).flatMap((ticket) =>
      ticket.workers.filter(hasActiveRun),
    );
  if (workers.length) {
    const tools = roleTools("worker", target);
    for (const worker of workers) {
      const id = worker.conversationId as ConversationId;
      const handle = await harness.conversation(id, context);
      if (!handle) throw new ProjectError("invalid_action", `Missing active Worker ${id}.`);
      await configureConversation(harness, handle, context, tools, {
        compaction: workerCompaction(target, worker.model),
      });
    }
  }
  return conversation;
}

export function resolveRouterCompactionSettings(options: {
  readonly models: Models;
  readonly model: ModelChoice | undefined;
  readonly routerContextTokens: number;
  readonly settingsCompaction?: CompactionSettings;
}): CompactionSettings | null | undefined {
  if (options.settingsCompaction !== undefined) return undefined;
  const ref = options.model;
  const window = ref && options.models.getModel(ref.provider, ref.modelId)?.contextWindow;
  if (window === undefined || window <= 1) return null;
  const usable = effectiveContextTokens(window, options.routerContextTokens);
  return {
    reserveTokens: window - usable,
    keepRecentTokens: Math.floor(historyBudget(usable) / 5),
    backgroundTokens: 0,
  };
}

export function resolveWorkerCompactionSettings(options: {
  readonly models: Models;
  readonly model: ModelChoice | undefined;
  readonly workerContextTokens: number;
  readonly settingsCompaction?: CompactionSettings;
}): CompactionSettings | null | undefined {
  if (options.settingsCompaction !== undefined) return undefined;
  const contextWindow =
    options.model === undefined
      ? undefined
      : options.models.getModel(options.model.provider, options.model.modelId)?.contextWindow;
  if (contextWindow === undefined || contextWindow <= 1) return null;
  const usable = effectiveContextTokens(contextWindow, options.workerContextTokens);
  return {
    reserveTokens: contextWindow - usable,
    keepRecentTokens: 0,
    backgroundTokens: Math.floor(usable * 0.05),
  };
}
