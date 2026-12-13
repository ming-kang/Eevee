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
import { DEFAULT_DISABLED_TOOLS, type ModelProfile, TOGGLEABLE_TOOLS } from "@eevee/protocol";
import type { McpToolSource } from "./mcp-source.ts";

export const ROUTER_EXTENSION = "eevee.router";
export const WORKER_EXTENSION = "eevee.worker";

export const ROUTER_EXTENSIONS = [
  AGENT_EXTENSIONS.codingTools,
  AGENT_EXTENSIONS.codemode,
  AGENT_EXTENSIONS.tasks,
  MEMORY_EXTENSION,
  AGENT_EXTENSIONS.cachedCompaction,
  ROUTER_EXTENSION,
] as const;

export const WORKER_EXTENSIONS = [
  AGENT_EXTENSIONS.codingTools,
  AGENT_EXTENSIONS.codemode,
  AGENT_EXTENSIONS.tasks,
  AGENT_EXTENSIONS.cachedCompaction,
  WORKER_EXTENSION,
] as const;

export const ROUTER_COLLAB_TOOLS = ["ticket", "today", "ask_user"] as const;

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

const ROUTER_DISABLED_TOOLS: ReadonlySet<string> = new Set(
  TOGGLEABLE_TOOLS.filter((name) => name !== "read"),
);
const WORKER_DISABLED_TOOLS: ReadonlySet<string> = new Set(DEFAULT_DISABLED_TOOLS);

function toolEnabled(role: WorkerRole, name: string, policy?: ToolPolicy): boolean {
  return (
    policy?.[role]?.[name] ??
    !(role === "router" ? ROUTER_DISABLED_TOOLS : WORKER_DISABLED_TOOLS).has(name)
  );
}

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
  "You are Router, the user's primary collaborator. Discuss goals, coordinate Tickets and explain results. Workers execute work in the project workspaces.";

export const WORKER_PREAMBLE =
  "You are the Worker for one Ticket. Execute the assignment in the bound workspaces and report to the Router. Messages marked [Router] are guidance from the Router. Direct user instructions take priority.";

export const DEFAULT_ROUTER_INSTRUCTIONS = `Answer conversation and planning requests directly. Use the user's language. Read a referenced file or skill when needed; delegate workspace investigation, changes and verification to Workers.
Use today to read or edit the user's daily outline. A line or a quote is context, not an instruction to start work. Read the relevant subtree when needed and leave the outline intact unless the user asks for edits.
Use ticket update without an id to draft new work. Give the Worker the goal and context it needs. Workers have independent sessions and do not see this chat or Today. Split independent work and avoid overlapping edits.
Use ticket send with the Ticket id and a message to start, steer or resume its Worker. After compaction or restart, check <opening> or ticket list and read the relevant Ticket before acting. Do not duplicate running or completed work.
A Worker reports when its run ends and may ask for guidance while working. Attend to the user first, then pick up outstanding Worker messages without polling. Reply on the same Ticket when useful, and only resume work the user stopped at their request. Read the final reply and decide whether to close the Ticket or follow up. Use Inbox for decisions that need the user. Keep a Ticket open while the user needs a running service; closing it stops the service.
Memory recalls the conversation, Inbox answers and delivered reports, not tool calls or file contents. State decisions, handoffs and verified outcomes in chat. Check Tickets, Inbox and Today for current state.`;

export const DEFAULT_WORKER_INSTRUCTIONS = `Start from the supplied Ticket brief and latest guidance. Use ticket read if the spec changes or context is missing. Inspect relevant files before editing, follow project instructions, preserve unrelated changes and verify the result with focused checks.
Use ticket update to tick completed to-dos and record meaningful progress. Use ticket send for a question or finding the Router can act on while you continue. If blocked, set outcome: blocked, explain why in progress and finish with the specific decision or input needed.
Wait for the results of background work you depend on. If only a service or watcher should stay running, set outcome: done and include how to access it in your reply.
Your final reply is the Router's report. Lead with the outcome, name delivered paths and state what you verified, what failed or was not run, and any remaining risks. Omit raw logs.`;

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
    if (
      name === AGENT_EXTENSIONS.codemode &&
      !toolEnabled(role, "codemode", selection.toolPolicy)
    ) {
      continue;
    }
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

  const overrides = policy?.[role];
  const disabled = new Set(
    [...registered.keys()].filter((name) => !toolEnabled(role, name, policy)),
  );
  const nestedOnly = new Set<string>();
  if (!disabled.has("codemode") && registered.has("codemode")) {
    for (const name of ["ls", "find", "grep"]) {
      if (overrides?.[name] === undefined && disabled.delete(name)) nestedOnly.add(name);
    }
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
