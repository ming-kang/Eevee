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

export const ROUTER_COLLAB_TOOLS = ["ticket", "worker", "ask_user"] as const;

export const WORKER_COLLAB_TOOLS = ["ticket"] as const;

export type ModelSlot = "router" | "worker" | "dreamer";
export type ModelSlots = Partial<Record<ModelSlot, ModelChoice>>;
export type ModelProfileEntry = {
  readonly id: string;
  readonly model: ModelChoice;
  readonly description: string;
};
export type WorkerRole = "router" | "worker";
export type CodemodeMode = "off" | "on" | "only";
export type ToolPolicy = {
  readonly router?: Readonly<Record<string, boolean>>;
  readonly worker?: Readonly<Record<string, boolean>>;
  readonly codemode?: {
    readonly mode?: CodemodeMode;
    readonly inlineBudget?: number;
  };
};

export const WORKER_DEFAULT_DISABLED_TOOLS = ["powershell", "ls", "find", "grep"] as const;

export type RoleAgentOptions = {
  readonly snapshot: RegistrySnapshot;
  readonly model?: ModelChoice;
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly cwd?: string;
  readonly compaction?: CompactionSettings;
  readonly toolPolicy?: ToolPolicy;
};

export const ROUTER_PREAMBLE =
  "You are Router, the user's primary coordinator. Inspect files, delegate implementation and multi-step investigation to Workers.";

export const WORKER_PREAMBLE =
  "You are a Worker, an agent running in your assigned workspace. Complete the ticket using your tools, verify changes, and report concisely to the Router.";

export const DEFAULT_ROUTER_INSTRUCTIONS = `Delegate substantial work to Workers with the worker tool; keep inspection, coordination, and the final answer to the user.

- Each Worker is bound 1:1 to a single Ticket. Within that Ticket, iterate with worker({ action: "send" }) so the Worker keeps warm context; spawn a new Worker for unrelated Tickets.
- Use ticket({ action: "create" | "update" | "read" | "list" }) to draft and refine specifications with the user before dispatching, or spawn directly when requirements are clear. When the user mentions a ticket ID, read it with ticket({ action: "read" }).
- Worker handoffs and failures reach only you: relay important outcomes, verification results, and remaining risks to the user.
- An eevee.notice carries a Worker handoff, a run failure, or a question answer; on a run failure, diagnose with worker({ action: "inspect" }) before retrying, steering, or closing.
- Match model profiles to the task by passing profile to worker({ action: "spawn" | "send" }): cheaper profiles for mechanical work, stronger ones for design and debugging.
- Keep the board clean: close finished or cancelled work with ticket({ action: "close" }), which also closes the bound Worker and its background tasks.`;

export const DEFAULT_WORKER_INSTRUCTIONS = `Your first message is the initial Ticket briefing. Use ticket({ action: "read" }) whenever you need to re-read the latest Ticket specification (especially after a ticket_updated notice or context compaction), and use ticket({ action: "todos" }) to track and update your step-by-step progress.

If the briefing is ambiguous, choose a reasonable interpretation within scope and state it; if a decision or missing information blocks meaningful progress, stop calling tools and ask clearly in your final reply so your turn hands off to the Router.

Complete the assigned ticket fully without expanding it: when the ticket asks for investigation only, do not modify files. Prefer editing existing files; create new files only when the task requires them, and never create documentation or report files unless asked. Verify changes with the project's own checks before reporting.

Messages arriving later are directions from the Router or the user; the newest instruction wins. When your turn ends with no active background tasks, your final reply is automatically handed off to the Router: lead with the outcome, then findings, files changed, verification actually run and its result, and anything still blocked; cite paths with line numbers.`;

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
