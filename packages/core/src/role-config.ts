import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  type AgentChange,
  AgentDoc,
  type AgentState,
  type CompactionSettings,
  type Conversation,
  type Harness,
} from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import { type AgentRole, effectiveContextTokens } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import type { ProjectConfig } from "./project-config.ts";
import { buildRoleAgent, type RoleAgentOptions, type RoleSelection, roleTools } from "./roles.ts";
import { listStoredTickets } from "./ticket-store.ts";
import { workerConversationId } from "./ticket-workers.ts";

function modelToolsChange(
  desired: ReturnType<typeof roleTools>,
  state: Readonly<AgentState> | undefined,
): AgentChange["modelTools"] {
  const stored = state?.modelTools;
  const filter = stored !== undefined && !Array.isArray(stored) ? stored : undefined;
  const add = (filter?.add ?? []).flatMap((name) => desired.registered.get(name) ?? []);
  if (desired.modelTools !== null) {
    return { remove: desired.modelTools.remove, ...(add.length > 0 ? { add } : {}) };
  }
  if (filter?.remove?.length) return add.length > 0 ? { add } : null;
  return undefined;
}

async function configureConversation(
  harness: Harness,
  conversation: Conversation,
  context: Context,
  desired: ReturnType<typeof roleTools>,
  settings: RoleAgentOptions,
): Promise<void> {
  const state = await harness.snapshot(AgentDoc, conversation.id, context);
  const agent = buildRoleAgent(desired, settings);
  await conversation.configure({ ...agent, modelTools: modelToolsChange(desired, state) }, context);
}

type RoleConfig = {
  readonly config: ProjectConfig;
  readonly models: Models;
  readonly settingsCompaction?: CompactionSettings;
};

export function roleCompaction(
  role: AgentRole,
  { config, models, settingsCompaction }: RoleConfig,
  model: ModelChoice | undefined,
): CompactionSettings | null | undefined {
  if (settingsCompaction !== undefined) return undefined;
  const window = model && models.getModel(model.provider, model.modelId)?.contextWindow;
  if (window === undefined || window <= 1) return null;
  const limit =
    role === "router" ? config.limits.routerContextTokens : config.limits.workerContextTokens;
  const usable = effectiveContextTokens(window, limit);
  return {
    reserveTokens: window - usable,
    keepRecentTokens: role === "router" ? Math.min(8_000, Math.floor(usable / 50)) : 0,
    backgroundTokens: role === "worker" ? Math.floor(usable * 0.05) : 0,
  };
}

export async function reconcileRoles(
  harness: Harness,
  target: RoleConfig & RoleSelection,
  context: Context,
  root?: Conversation,
): Promise<Conversation> {
  const { config } = target;
  const model = config.modelSlots?.router;
  const router = roleTools("router", target);
  const settings: RoleAgentOptions = {
    cwd: config.workspaces[0],
    ...(config.modelSlots !== undefined && {
      model: model ?? null,
      thinkingLevel: model?.thinkingLevel ?? null,
    }),
    compaction: roleCompaction("router", target, model),
    instructions: null,
  };
  const conversation =
    root ??
    (await harness.root(context, {
      agent: buildRoleAgent(router, settings),
    }));
  await configureConversation(harness, conversation, context, router, settings);
  const workers = (await listStoredTickets(harness, context)).flatMap((ticket) =>
    ticket.workers.filter((w) => w.closedAt === undefined),
  );
  if (workers.length) {
    const tools = roleTools("worker", target);
    for (const worker of workers) {
      const id = workerConversationId(worker.id);
      const handle = await harness.conversation(id, context);
      if (!handle) throw new ProjectError("internal_error", `Missing active Worker ${id}.`);
      await configureConversation(harness, handle, context, tools, {
        compaction: roleCompaction("worker", target, worker.model),
      });
    }
  }
  return conversation;
}
