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
import { DEFAULT_KEEP_RECENT_RATIO, effectiveContextTokens } from "@eevee/protocol";
import type { McpToolSource } from "./mcp-source.ts";
import { historyBudget } from "./memory/view.ts";
import {
  buildRouterAgent,
  type RoleSelection,
  resolveRoleExtensions,
  resolveRoleToolFilters,
  type ToolPolicy,
  type WorkerRole,
} from "./roles.ts";
import { listStoredTickets } from "./ticket-ops.ts";
import type { WorkerLauncher } from "./worker-launcher.ts";

export function sameExtensionOrder(
  current: readonly Extension[],
  desired: readonly Extension[],
): boolean {
  return (
    current.length === desired.length &&
    current.every((extension, idx) => extension.name === desired[idx]?.name)
  );
}

export function sameToolNames(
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

export function hasModelToolsRemoveFilter(state: Readonly<AgentState> | undefined): boolean {
  const filter = state?.modelTools;
  return filter !== undefined && !Array.isArray(filter) && Object.hasOwn(filter, "remove");
}

export function roleToolFilterChanges(
  role: WorkerRole,
  extensions: readonly Extension[],
  state: Readonly<AgentState> | undefined,
  policy: ToolPolicy | undefined,
  prepared?: {
    readonly desired: ReturnType<typeof resolveRoleToolFilters>;
    readonly registrations: ReadonlyMap<string, NonNullable<Extension["tools"]>[number]>;
  },
): {
  readonly tools: AgentChange["tools"];
  readonly modelTools: AgentChange["modelTools"];
} {
  const desired = prepared?.desired ?? resolveRoleToolFilters(role, extensions, policy);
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
  const registrations =
    prepared?.registrations ??
    new Map(
      extensions.flatMap((extension) =>
        (extension.tools ?? []).map((tool) => [tool.name, tool] as const),
      ),
    );
  const add = discovered.flatMap((name) => registrations.get(name) ?? []);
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

function prepareRoleToolConfig(
  role: WorkerRole,
  extensions: readonly Extension[],
  policy: ToolPolicy | undefined,
) {
  const registrations = new Map<string, NonNullable<Extension["tools"]>[number]>();
  for (const extension of extensions) {
    for (const tool of extension.tools ?? []) {
      registrations.set(tool.name, tool);
    }
  }
  return {
    desired: resolveRoleToolFilters(role, extensions, policy),
    registrations,
  };
}

export async function configureRoleConversation(
  harness: Harness,
  conversation: Conversation,
  role: WorkerRole,
  selection: RoleSelection,
  context: Context,
  precomputed?: {
    readonly extensions: readonly Extension[];
    readonly prepared: ReturnType<typeof prepareRoleToolConfig>;
  },
): Promise<void> {
  const extensions = precomputed?.extensions ?? resolveRoleExtensions(role, selection);
  const [current, state] = await Promise.all([
    conversation.agent(context),
    harness.snapshot(AgentDoc, conversation.id, context),
  ]);
  const filters = roleToolFilterChanges(
    role,
    extensions,
    state,
    selection.toolPolicy,
    precomputed?.prepared,
  );
  const change: AgentChange = {
    ...(sameExtensionOrder(current.extensions, extensions) ? {} : { extensions }),
    ...(filters.tools === undefined ? {} : { tools: filters.tools }),
    ...(filters.modelTools === undefined ? {} : { modelTools: filters.modelTools }),
  };
  if (Object.keys(change).length > 0) await conversation.configure(change, context);
}

export async function reconfigureRoles(
  harness: Harness,
  root: Conversation,
  selection: RoleSelection,
  context: Context,
): Promise<void> {
  const workerExtensions = resolveRoleExtensions("worker", selection);
  const workerPrepared = prepareRoleToolConfig("worker", workerExtensions, selection.toolPolicy);
  await Promise.all([
    configureRoleConversation(harness, root, "router", selection, context),
    listStoredTickets(harness, context).then((tickets) =>
      Promise.all(
        tickets.map(async (ticket) => {
          if (ticket.run === undefined) return;
          const convId = ticket.run.conversationId as ConversationId;
          const conversation = await harness.conversation(convId, context);
          if (conversation !== undefined) {
            await configureRoleConversation(harness, conversation, "worker", selection, context, {
              extensions: workerExtensions,
              prepared: workerPrepared,
            });
          }
        }),
      ),
    ),
  ]);
}

function compactionBudget(
  window: number | undefined,
  threshold: number,
  keepRecentRatio: number,
): CompactionSettings | null {
  if (window === undefined || window <= 1) return null;
  const usable = effectiveContextTokens(window, threshold);
  return {
    reserveTokens: window - usable,
    keepRecentTokens: Math.max(0, Math.min(usable, Math.round(usable * keepRecentRatio))),
    backgroundTokens: Math.floor(usable * 0.05),
  };
}

function resolveCompactionSettings(options: {
  readonly models: Models;
  readonly model: ModelChoice | undefined;
  readonly contextTokens: number;
  readonly keepRecentRatio: number;
  readonly settingsCompaction?: CompactionSettings;
}): CompactionSettings | null | undefined {
  if (options.settingsCompaction !== undefined) return undefined;
  const contextWindow =
    options.model === undefined
      ? undefined
      : options.models.getModel(options.model.provider, options.model.modelId)?.contextWindow;
  return compactionBudget(contextWindow, options.contextTokens, options.keepRecentRatio);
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
  readonly workerKeepRecentRatio?: number;
  readonly settingsCompaction?: CompactionSettings;
}): CompactionSettings | null | undefined {
  return resolveCompactionSettings({
    ...options,
    contextTokens: options.workerContextTokens,
    keepRecentRatio: options.workerKeepRecentRatio ?? DEFAULT_KEEP_RECENT_RATIO,
  });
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

export async function reconfigureWorkerCompactions(
  harness: Harness,
  launcher: WorkerLauncher,
  context: Context,
): Promise<void> {
  const tickets = await listStoredTickets(harness, context);
  await Promise.all(
    tickets.map(async (ticket) => {
      if (ticket.run === undefined) return;
      const compaction = launcher.workerCompaction(
        ticket.run.model ?? launcher.defaultWorkerModel(),
      );
      if (compaction === undefined) return;
      const convId = ticket.run.conversationId as ConversationId;
      const [conversation, state] = await Promise.all([
        harness.conversation(convId, context),
        harness.snapshot(AgentDoc, convId, context),
      ]);
      if (conversation === undefined) return;
      if (!sameCompactionSettings(state?.compaction, compaction)) {
        await conversation.configure({ compaction }, context);
      }
    }),
  );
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
  const routerAgent = buildRouterAgent({
    ...selection,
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
    const routerExtensions = resolveRoleExtensions("router", selection);
    const routerState = await options.harness.snapshot(AgentDoc, root.id, options.context);
    const filters = roleToolFilterChanges(
      "router",
      routerExtensions,
      routerState,
      options.toolPolicy,
    );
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
