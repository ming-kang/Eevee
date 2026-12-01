import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  AgentChange,
  CompactionSettings,
  Extension,
  RegistrySnapshot,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  AGENT_EXTENSIONS,
  BASE_EXTENSION,
  getMcpServerExtensionRoles,
  MCP_SERVER_EXTENSION_PREFIX,
  type ModelChoice,
} from "@eevee/agent";
import { MEMORY_EXTENSION } from "@eevee/memory";
import {
  type CodemodeMode,
  type ModelProfile,
  WORKER_DEFAULT_DISABLED_TOOLS,
} from "@eevee/protocol";

export const ROUTER_EXTENSION = "eevee.router";
export const WORKER_EXTENSION = "eevee.worker";

export const ROUTER_EXTENSIONS = [
  AGENT_EXTENSIONS.readonlyTools,
  AGENT_EXTENSIONS.shellPaths,
  AGENT_EXTENSIONS.codemode,
  AGENT_EXTENSIONS.toolSearch,
  MEMORY_EXTENSION,
  AGENT_EXTENSIONS.mcp,
  ROUTER_EXTENSION,
] as const;

export const WORKER_EXTENSIONS = [
  AGENT_EXTENSIONS.codingTools,
  AGENT_EXTENSIONS.shellPaths,
  AGENT_EXTENSIONS.tasks,
  AGENT_EXTENSIONS.codemode,
  AGENT_EXTENSIONS.toolSearch,
  AGENT_EXTENSIONS.cachedCompaction,
  WORKER_EXTENSION,
  AGENT_EXTENSIONS.mcp,
] as const;

export const ROUTER_COLLAB_TOOLS = ["ticket", "ask_user"] as const;

export const WORKER_COLLAB_TOOLS = ["ticket"] as const;

export type ModelSlot = "router" | "worker" | "dreamer";
export type ModelSlots = Partial<Record<ModelSlot, ModelChoice>>;
export type ModelProfileEntry = Readonly<ModelProfile>;
export type WorkerRole = "router" | "worker";
export type { CodemodeMode };
export type ToolPolicy = {
  readonly router?: Readonly<Record<string, boolean>>;
  readonly worker?: Readonly<Record<string, boolean>>;
  readonly codemode?: {
    readonly mode?: CodemodeMode;
    readonly inlineBudget?: number;
  };
};

export { WORKER_DEFAULT_DISABLED_TOOLS };

export type RoleAgentOptions = {
  readonly snapshot: RegistrySnapshot;
  readonly model?: ModelChoice;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly cwd?: string;
  readonly compaction?: CompactionSettings;
  readonly toolPolicy?: ToolPolicy;
};

export const ROUTER_PREAMBLE =
  "You are Router, the user's primary coordinator. Inspect files, shape Tickets, delegate execution by starting Tickets, and protect the user's attention with Inbox items.";

export const WORKER_PREAMBLE =
  "You are a Worker, an agent running in your assigned workspace. Complete your assigned Ticket using your tools, verify changes, and report concisely to the Router.";

export const DEFAULT_ROUTER_INSTRUCTIONS = `Coordinate work through Tickets and Inbox items while keeping direct inspection, synthesis, and user communication in your own hands.

- 1 Ticket = 1 execution session: shape requirements in a draft Ticket with ticket(create/edit), start execution with ticket(start), and iterate on follow-ups or fixes with ticket(send) so the execution session retains warm context. Avoid concurrent open Tickets editing the same files.
- Verify before closing: execution handoffs and failures reach only you. Inspect changes, test evidence, and logs via ticket(logs) before closing a Ticket with ticket(accept) or ticket(cancel) and reporting outcomes and remaining risks to the user.
- Protect user attention: use ask_user only for decisions, review requests, or failure escalations that require the user, attaching ticketId when tied to a Ticket.
- Match model profiles to the task: pass profile to ticket(start/send) — lighter profiles for mechanical edits or quick checks, stronger ones for architecture and hard debugging.`;

export const DEFAULT_WORKER_INSTRUCTIONS = `Your first message is the initial Ticket briefing. Complete the assigned Ticket without expanding its scope: when asked only to investigate, do not modify files; prefer editing existing files over creating new ones, never create unsolicited documentation or report files, and verify changes with the project's checks.

Messages arriving later are updates from the Router or the user; the newest instruction wins. If the briefing is ambiguous, pick a reasonable interpretation within scope and state it.

When your turn ends with no active background tasks, your final reply is automatically handed off to the Router:
- If blocked on a missing decision or information, stop calling tools and ask your question clearly in your final reply.
- When finished, lead with the outcome, then key findings, files changed, verification run and its result, and anything still blocked; cite paths with line numbers.`;

export function parseModelSpec(spec: string, models: Models): ModelChoice | undefined {
  const separator = spec.indexOf("/");
  if (separator <= 0 || separator === spec.length - 1) return undefined;
  const provider = spec.slice(0, separator);
  const modelId = spec.slice(separator + 1);
  if (models.getModel(provider, modelId) === undefined) return undefined;
  return { provider, modelId };
}

export function resolveRoleExtensions(
  role: WorkerRole,
  snapshot: RegistrySnapshot,
  policy?: ToolPolicy,
): Extension[] {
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
    if (name === AGENT_EXTENSIONS.codemode && policy?.codemode?.mode === "off") continue;
    add(name);
  }
  if (snapshot.extension(AGENT_EXTENSIONS.mcp) !== undefined) {
    for (const extension of snapshot.installed()) {
      if (!extension.name.startsWith(MCP_SERVER_EXTENSION_PREFIX)) continue;
      const roles = getMcpServerExtensionRoles(extension);
      if (roles !== undefined && roles[role] === false) continue;
      add(extension.name);
    }
  }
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
  for (const [name, enabled] of Object.entries(overrides ?? {})) {
    if (enabled) disabled.delete(name);
    else disabled.add(name);
  }

  const remove = [...registered.values()].filter((tool) => disabled.has(tool.name));
  const tools = remove.length > 0 ? { remove } : null;
  if (
    policy?.codemode?.mode !== "only" ||
    !extensions.some((extension) => extension.name === AGENT_EXTENSIONS.codemode)
  ) {
    return { tools, modelTools: null };
  }
  const modelRemove = [...registered.values()].filter(
    (tool) => tool.name !== "codemode" && !disabled.has(tool.name),
  );
  return { tools, modelTools: modelRemove.length > 0 ? { remove: modelRemove } : null };
}

export function buildRouterAgent(options: RoleAgentOptions): AgentChange {
  return buildRoleAgent("router", options);
}

export function buildWorkerAgent(options: RoleAgentOptions): AgentChange {
  return buildRoleAgent("worker", options);
}

function buildRoleAgent(role: WorkerRole, options: RoleAgentOptions): AgentChange {
  const thinkingLevel = options.thinkingLevel ?? options.model?.thinkingLevel;
  const extensions = resolveRoleExtensions(role, options.snapshot, options.toolPolicy);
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
