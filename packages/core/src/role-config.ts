import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  type AgentChange,
  AgentDoc,
  type AgentState,
  type CompactionSettings,
  type Conversation,
  type ConversationId,
  type Extension,
  type Harness,
  type Registry,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import { effectiveContextTokens } from "@eevee/protocol";
import type { StoredWorker } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { McpToolSource } from "./mcp-source.ts";
import { historyBudget } from "./memory/view.ts";
import { buildRoleAgent, type RoleSelection, roleTools, type ToolPolicy } from "./roles.ts";
import { listStoredTickets } from "./ticket-ops.ts";
import { hasActiveRun } from "./ticket-workers.ts";
import type { WorkerLauncher } from "./worker-launcher.ts";

function sameExtensionOrder(current: readonly Extension[], desired: readonly Extension[]): boolean {
  return (
    current.length === desired.length &&
    current.every((extension, idx) => extension.name === desired[idx]?.name)
  );
}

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

async function configureConversation(
  harness: Harness,
  conversation: Conversation,
  context: Context,
  desired: ReturnType<typeof roleTools>,
  compaction?: CompactionSettings | null,
): Promise<void> {
  const [current, state] = await Promise.all([
    conversation.agent(context),
    harness.snapshot(AgentDoc, conversation.id, context),
  ]);
  const { tools, modelTools } = roleToolFilterChanges(desired, state);
  const change: AgentChange = {
    ...(sameExtensionOrder(current.extensions, desired.extensions)
      ? {}
      : { extensions: desired.extensions }),
    ...(tools === undefined ? {} : { tools }),
    ...(modelTools === undefined ? {} : { modelTools }),
    ...(compaction !== undefined &&
      !sameCompactionSettings(state?.compaction, compaction) && { compaction }),
  };
  if (Object.keys(change).length) await conversation.configure(change, context);
}

export async function reconfigureRoles(
  harness: Harness,
  root: Conversation,
  selection: RoleSelection,
  launcher: WorkerLauncher,
  context: Context,
  openingWorkers?: readonly StoredWorker[],
): Promise<void> {
  const workers =
    openingWorkers ??
    (await listStoredTickets(harness, context)).flatMap((ticket) =>
      ticket.workers.filter(hasActiveRun),
    );
  const router =
    !openingWorkers || selection.mcp
      ? configureConversation(harness, root, context, roleTools("router", selection))
      : undefined;
  if (!workers.length) return router;
  const tools = roleTools("worker", selection);
  await Promise.all([
    router,
    ...workers.map(async (worker) => {
      const id = worker.conversationId as ConversationId;
      const conversation = await harness.conversation(id, context);
      if (!conversation) throw new ProjectError("invalid_action", `Missing active Worker ${id}.`);
      const compaction = launcher.workerCompaction(worker.model ?? launcher.defaultWorkerModel());
      await configureConversation(harness, conversation, context, tools, compaction);
    }),
  ]);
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

function sameCompactionSettings(
  current: CompactionSettings | undefined,
  desired: CompactionSettings | null,
): boolean {
  if (desired === null) return current === undefined;
  return (
    current !== undefined &&
    current.enabled === desired.enabled &&
    current.reserveTokens === desired.reserveTokens &&
    current.keepRecentTokens === desired.keepRecentTokens &&
    current.backgroundTokens === desired.backgroundTokens &&
    current.modelOverrides === undefined
  );
}

export async function prepareWorkerCompaction(
  harness: Harness,
  conversation: Conversation,
  compaction: CompactionSettings | null | undefined,
  context: Context,
) {
  if (compaction === undefined) return;
  const state = await harness.snapshot(AgentDoc, conversation.id, context);
  if (!sameCompactionSettings(state?.compaction, compaction)) {
    await conversation.configure({ compaction }, context);
  }
}

export async function openRootConversation(options: {
  readonly harness: Harness;
  readonly registry: Registry;
  readonly cwd: string;
  readonly hasModelSlots: boolean;
  readonly routerModel: ModelChoice | undefined;
  readonly compaction: CompactionSettings | null | undefined;
  readonly toolPolicy: ToolPolicy | undefined;
  readonly mcp: McpToolSource | undefined;
  readonly context: Context;
}): Promise<Conversation> {
  const { compaction } = options;
  const selection: RoleSelection = {
    snapshot: options.registry.snapshot(),
    toolPolicy: options.toolPolicy,
    mcp: options.mcp,
  };
  const desired = roleTools("router", selection);
  const routerAgent = buildRoleAgent(desired, {
    ...(options.routerModel === undefined ? {} : { model: options.routerModel }),
    cwd: options.cwd,
    ...(compaction == null ? {} : { compaction }),
  });

  const rootExisted =
    (await options.harness.conversation(ROOT_CONVERSATION_ID, options.context)) !== undefined;
  const root = await options.harness.root(options.context, { agent: routerAgent });
  if (rootExisted) {
    const clearModelFields = !options.hasModelSlots
      ? {}
      : options.routerModel === undefined
        ? ({ model: null, thinkingLevel: null } as const)
        : options.routerModel.thinkingLevel === undefined
          ? ({ thinkingLevel: null } as const)
          : {};
    const routerState = await options.harness.snapshot(AgentDoc, root.id, options.context);
    const filters = roleToolFilterChanges(desired, routerState);
    await root.configure(
      {
        ...routerAgent,
        ...(compaction === undefined ? {} : { compaction }),
        tools: filters.tools,
        modelTools: filters.modelTools,
        ...clearModelFields,
        instructions: null,
      },
      options.context,
    );
  }
  return root;
}
