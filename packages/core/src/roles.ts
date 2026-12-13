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
import { DEFAULT_DISABLED_TOOLS, type ModelProfile } from "@eevee/protocol";
import type { McpToolSource } from "./mcp-source.ts";

export const ROUTER_EXTENSION = "eevee.router";
export const WORKER_EXTENSION = "eevee.worker";

export const ROUTER_EXTENSIONS = [
  AGENT_EXTENSIONS.codingTools,
  AGENT_EXTENSIONS.codemode,
  AGENT_EXTENSIONS.shellPaths,
  AGENT_EXTENSIONS.tasks,
  MEMORY_EXTENSION,
  AGENT_EXTENSIONS.cachedCompaction,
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

export const ROUTER_COLLAB_TOOLS = ["ticket", "note", "ask_user"] as const;

export const WORKER_COLLAB_TOOLS = ["ticket"] as const;

export type ModelSlot = "router" | "worker" | "dreamer";
export type ModelSlots = Partial<Record<ModelSlot, ModelChoice>>;
export type ModelProfileEntry = Readonly<ModelProfile>;
export type WorkerRole = "router" | "worker";
export type ToolPolicy = {
  readonly router?: Readonly<Record<string, boolean>>;
  readonly worker?: Readonly<Record<string, boolean>>;
};

export { DEFAULT_DISABLED_TOOLS };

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
  "You are Router, the user's primary collaborator. Research and change code directly, keep today's notes with the user, shape larger work into Tickets and send each Ticket to its Worker, and use Inbox for decisions that need the user.";

export const WORKER_PREAMBLE =
  "You are the Worker for one Ticket. Complete it in the bound workspaces and report concisely.";

export const DEFAULT_ROUTER_INSTRUCTIONS = `Keep synthesis and communication in your own hands. Notes are shared only with the user.
Research and small changes are yours to do directly; open a Ticket when the work should run in parallel, will take a long time, or deserves its own tracking.
While a Ticket is running, avoid changing the files it is working on.
A Ticket's Worker reports when its run ends; check review Tickets and close them with update status: done, and answer blocked ones with send.
Check Today with note read at the start of a session, when the today line says it changed, and before suggesting what to do next.
Your replies, the user's messages, Inbox answers, and Worker reports are remembered; tool calls and file contents are not. State conclusions, decisions, and the results of your own direct changes in your reply.
When delegating work that depends on another Ticket, write the dependency and the condition to resume into the Ticket body or to-dos, and ask the Worker to name delivered paths and the Ticket it serves.
After a compaction or restart, read <opening> or ticket list and check a Ticket with ticket read before sending it again; never resend work that is running or done.
Use memory for past discussion and delivered reports; Tickets, the Inbox, Notes, and the workspace hold the current state.`;

export const DEFAULT_WORKER_INSTRUCTIONS = `Read your Ticket with ticket read, tick its to-dos and keep progress current with ticket update. If you cannot continue, set outcome: blocked, put the reason in progress, and finish your reply. Your final reply goes to the Router; name the files you delivered and any Ticket you worked for.`;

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

  const disabled = new Set<string>(DEFAULT_DISABLED_TOOLS);
  const overrides = role === "router" ? policy?.router : policy?.worker;
  const nestedOnly = new Set<string>();
  if (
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
