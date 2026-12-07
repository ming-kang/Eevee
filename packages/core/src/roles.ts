import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  AgentChange,
  CompactionSettings,
  Extension,
  RegistrySnapshot,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import { AGENT_EXTENSIONS, BASE_EXTENSION, type ModelChoice } from "@eevee/agent";
import { MEMORY_EXTENSION } from "@eevee/memory";
import { type ModelProfile, WORKER_DEFAULT_DISABLED_TOOLS } from "@eevee/protocol";
import type { McpToolSource } from "./mcp-source.ts";

export const ROUTER_EXTENSION = "eevee.router";
export const WORKER_EXTENSION = "eevee.worker";

export const ROUTER_EXTENSIONS = [
  AGENT_EXTENSIONS.readonlyTools,
  AGENT_EXTENSIONS.shellPaths,
  MEMORY_EXTENSION,
  ROUTER_EXTENSION,
] as const;

export const WORKER_EXTENSIONS = [
  AGENT_EXTENSIONS.codingTools,
  AGENT_EXTENSIONS.codemode,
  AGENT_EXTENSIONS.shellPaths,
  AGENT_EXTENSIONS.tasks,
  AGENT_EXTENSIONS.cachedCompaction,
  WORKER_EXTENSION,
] as const;

export const ROUTER_COLLAB_TOOLS = [
  "note",
  "ticket",
  "dispatch_worker",
  "message_worker",
  "list_workers",
  "stop_worker",
  "ask_user",
] as const;

export const WORKER_COLLAB_TOOLS = ["ticket_progress"] as const;

export type ModelSlot = "router" | "worker" | "dreamer";
export type ModelSlots = Partial<Record<ModelSlot, ModelChoice>>;
export type ModelProfileEntry = Readonly<ModelProfile>;
export type WorkerRole = "router" | "worker";
export type ToolPolicy = {
  readonly router?: Readonly<Record<string, boolean>>;
  readonly worker?: Readonly<Record<string, boolean>>;
};

export { WORKER_DEFAULT_DISABLED_TOOLS };

export type RoleSelection = {
  readonly snapshot: RegistrySnapshot;
  readonly toolPolicy?: ToolPolicy;
  readonly mcp?: Pick<McpToolSource, "extensionNamesFor">;
};

export type RoleAgentOptions = RoleSelection & {
  readonly model?: ModelChoice;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly cwd?: string;
  readonly compaction?: CompactionSettings;
};

export const ROUTER_PREAMBLE =
  "You are Router, the user's primary coordinator. Collaborate on Markdown Notes, track background work on the Ticket board, dispatch Workers, and use Inbox for decisions that need the user.";

export const WORKER_PREAMBLE =
  "You are a background Worker. Complete the assigned Ticket in the bound workspaces, update its progress when helpful, and report concisely.";

export const DEFAULT_ROUTER_INSTRUCTIONS = `Keep synthesis and communication in your own hands. Notes are shared only with the user.
Workers report back automatically; message them only while running or shortly after they finish.`;

export const DEFAULT_WORKER_INSTRUCTIONS = `Complete the Router's request in the bound workspaces and verify your work. Use ticket_progress to note brief milestones on your Ticket. Your final reply is forwarded directly to the Router.`;

export function parseModelSpec(spec: string, models: Models): ModelChoice | undefined {
  const separator = spec.indexOf("/");
  if (separator <= 0 || separator === spec.length - 1) return undefined;
  const provider = spec.slice(0, separator);
  const modelId = spec.slice(separator + 1);
  if (models.getModel(provider, modelId) === undefined) return undefined;
  return { provider, modelId };
}

export function resolveRoleExtensions(role: WorkerRole, selection: RoleSelection): Extension[] {
  const { snapshot } = selection;
  const selected: Extension[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (seen.has(name)) return;
    const extension = snapshot.extension(name);
    if (extension === undefined) return;
    seen.add(name);
    selected.push(extension);
  };

  add(BASE_EXTENSION);
  for (const name of role === "router" ? ROUTER_EXTENSIONS : WORKER_EXTENSIONS) {
    add(name);
  }
  for (const name of selection.mcp?.extensionNamesFor(role) ?? []) add(name);
  return selected;
}

export function resolveRoleToolFilters(
  role: WorkerRole,
  extensions: readonly Extension[],
  policy?: ToolPolicy,
): {
  readonly tools: { readonly remove: ToolRegistration[] } | null;
  readonly modelTools: { readonly remove: ToolRegistration[] } | null;
} {
  const registered = new Map<string, ToolRegistration>();
  for (const extension of extensions) {
    for (const tool of extension.tools ?? []) registered.set(tool.name, tool);
  }

  const disabled = new Set<string>(role === "worker" ? WORKER_DEFAULT_DISABLED_TOOLS : []);
  const overrides = role === "router" ? policy?.router : policy?.worker;
  const nestedOnly = new Set<string>();
  if (
    role === "worker" &&
    overrides?.codemode !== false &&
    extensions.some((extension) => extension.name === AGENT_EXTENSIONS.codemode)
  ) {
    for (const name of ["ls", "find", "grep"]) {
      if (overrides?.[name] === undefined && disabled.delete(name)) nestedOnly.add(name);
    }
  }
  for (const [name, enabled] of Object.entries(overrides ?? {})) {
    if (enabled) disabled.delete(name);
    else disabled.add(name);
  }

  const remove = [...registered.values()].filter((tool) => disabled.has(tool.name));
  const modelRemove = [...registered.values()].filter((tool) => nestedOnly.has(tool.name));
  return {
    tools: remove.length > 0 ? { remove } : null,
    modelTools: modelRemove.length > 0 ? { remove: modelRemove } : null,
  };
}

export function buildRouterAgent(options: RoleAgentOptions): AgentChange {
  return buildRoleAgent("router", options);
}

export function buildWorkerAgent(options: RoleAgentOptions): AgentChange {
  return buildRoleAgent("worker", options);
}

function buildRoleAgent(role: WorkerRole, options: RoleAgentOptions): AgentChange {
  const thinkingLevel = options.thinkingLevel ?? options.model?.thinkingLevel;
  const extensions = resolveRoleExtensions(role, options);
  const filters = resolveRoleToolFilters(role, extensions, options.toolPolicy);
  return {
    extensions,
    tools: filters.tools,
    modelTools: filters.modelTools,
    ...(options.model === undefined
      ? {}
      : { model: { provider: options.model.provider, modelId: options.model.modelId } }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.compaction === undefined ? {} : { compaction: options.compaction }),
  };
}
