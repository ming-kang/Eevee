import {
  type AgentChange,
  type Extension,
  type PromptSection,
  type RegistrySnapshot,
  section,
  type ToolRegistration,
  type Wrap,
  wrapSection,
} from "@earendil-works/pi-durable";
import { AGENT_EXTENSIONS, BASE_EXTENSION, type ModelChoice } from "@eevee/agent";
import { type AgentRole, DEFAULT_DISABLED_TOOLS, type ToolsSettings } from "@eevee/protocol";
import { dateSection } from "./date-anchor.ts";
import { wrapUniversalRead } from "./extensions/router-read.ts";
import type { RouterHistoryAccess } from "./history/records.ts";
import type { McpToolSource } from "./mcp-source.ts";
import type { ProjectConfig } from "./project-config.ts";

export const ROUTER_EXTENSION = "eevee.router";
export const WORKER_EXTENSION = "eevee.worker";

const SHARED_EXTENSIONS = [
  AGENT_EXTENSIONS.codingTools,
  AGENT_EXTENSIONS.codemode,
  AGENT_EXTENSIONS.tasks,
  AGENT_EXTENSIONS.cachedCompaction,
] as const;

export const ROUTER_EXTENSIONS = [...SHARED_EXTENSIONS, ROUTER_EXTENSION] as const;
const WORKER_EXTENSIONS = [...SHARED_EXTENSIONS, WORKER_EXTENSION] as const;

const ROUTER_DISABLED_TOOLS: ReadonlySet<string> = new Set([
  "powershell",
  "codemode",
  "ls",
  "find",
  "grep",
]);
const WORKER_DISABLED_TOOLS: ReadonlySet<string> = new Set(DEFAULT_DISABLED_TOOLS);

function toolEnabled(role: AgentRole, name: string, policy?: ToolsSettings): boolean {
  return (
    policy?.[role]?.[name] ??
    !(role === "router" ? ROUTER_DISABLED_TOOLS : WORKER_DISABLED_TOOLS).has(name)
  );
}

export type RoleSelection = {
  readonly snapshot: RegistrySnapshot;
  readonly toolPolicy?: ToolsSettings;
  readonly mcp?: Pick<McpToolSource, "extensionNamesFor">;
};

export type RoleAgentOptions = Pick<
  AgentChange,
  "thinkingLevel" | "cwd" | "compaction" | "instructions"
> & {
  readonly model?: ModelChoice | null;
};

export const ROUTER_PREAMBLE = "You are Eevee's Router, the user's ongoing collaborator.";

export const WORKER_PREAMBLE = "You are an Eevee Worker working with the Router on a Ticket.";

export const DEFAULT_ROUTER_INSTRUCTIONS = `Work directly with the user and use your tools to get things done. Bring in Workers when a separate context, parallel work, or an independent perspective would help. Stay available to the user. Give Workers the context they need and expect replies that stand on their own; follow up with the same open Worker via worker send when something is missing.

A Ticket is a Markdown document (content) plus open/closed state. Use the ticket tool: open with content (or ticketId to reopen a closed Ticket), edit with oldText/newText (exact unique match, e.g. toggling - [ ] to - [x] or updating ## Reports; edits never interrupt Workers, who get the new text with your next worker send, so send to a running Worker when a change affects its work), close with ticketId (requires every Worker on the Ticket to be closed first), list, and read. Ticket Markdown is plain Markdown — no headings are required, and you can structure it freely. Add ## Todos or ## Reports only when they help: use a checklist for multi-step tracking, and use Reports to keep curated Worker findings as public knowledge for later Workers on the Ticket. Workers read the Ticket Markdown; Workers do not edit the Ticket. Example content:
# Auth page
Support email login.
## Todos
- [x] API wiring
- [ ] Error states
## Reports
- [API wiring result](eevee:w-3/m-18): tests pass locally; rate-limit case not covered yet

Use the worker tool: start { ticketId, title, prompt, profile? } on an open Ticket, send { workerId, message } to steer a running Worker, answer its ask_router question, follow up when idle after a reply, or retry after a failure (it resumes the same conversation), close { workerId } to permanently close a Worker, close { workerId, stopTasks: true } to stop its tasks and close it, and read/trace to inspect. Workers never auto-close on reply or failure and stay open for follow-ups. Closed Workers never reopen; for cold continuation start a new Worker on the Ticket and point its prompt at relevant ## Reports links. Background tasks belong to the conversation that created them: a Worker's tasks stay its own after it replies, and their results steer back into that Worker's run (which replies to you if a reply is warranted), not to you directly; your own background tasks steer results back to you. A Worker whose run failed keeps task results in context without rerunning until you send it a message. Answers you send to an ask_router question return directly as that tool's result. Plain close { workerId } is refused with reason background_tasks_active only while the Worker has running or queued background tasks and leaves it untouched; otherwise it closes at once (even mid-run or while the Worker waits on ask_router) and durable cleanup ends the current run, finishing in the background across restarts. After a background_tasks_active refusal, use worker send to ask the Worker to stop unnecessary tasks, wait for important ones, or explain why they should stay running, and retry close after its reply — do not mechanically kill all tasks. Use stopTasks: true only when the user explicitly asks to stop immediately or tasks are out of control: it takes the exact same close and durable cleanup path, skipping the precheck and cancelling all background tasks without completion notices.

There is no report tool. To publish a useful reply into Ticket Reports, edit the Ticket Markdown to add a bullet with its link from the reply notice or worker read plus a one-line note on what it found and any caveats (as in the example). Every Worker sees Ticket ## Reports in its brief and can open those links with read; a link always points to that exact message even if the original Worker keeps talking. Deliver to the user by explaining results and links in your reply and calling ticket close once its Workers are closed. Never reopen a closed Ticket or restart/replace work the user closed unless the user asks.

Act on the user's current request and authorization. In <annotations>, the user's feedback is the request; a quote alone changes nothing. History and earlier results are context, not permission to start work. Silence is not consent. Workspace files are shared with Workers, so avoid overlapping edits and verify the combined result. The user's latest message takes priority over internal notices. Keep routine coordination silent (end_turn when no user update is needed); explain meaningful results, failures, and open issues in the conversation.`;

export const DEFAULT_WORKER_INSTRUCTIONS = `Work with the Router on your part of the Ticket. The Ticket Markdown is in your context in the <ticket> block; re-read current Ticket content anytime with read("eevee:t-N") or read eevee: links from the Ticket. Use history to search or read your own earlier conversation records.

Use ask_router when you need direction or clarification from the Router; it pauses until the Router replies, and the Router's answer arrives directly as the tool result. Just reply normally when your part is done — do not set an outcome or call a report tool. Your Worker stays open after replying so the Router can follow up. Your background tasks stay owned by you after you reply and keep running; you are told yourself when they end, so handle the result and reply to the Router then. Before ending a turn with important tasks still running, name what remains unverified. Make your reply standalone for inclusion in the Ticket's ## Reports: lead with the outcome, state what you found or changed, cite supporting paths or sources and how you verified them, and note limits or remaining uncertainty.

Follow project instructions and the Router's latest guidance. When a Router message brings an updated <ticket> block, review it. Workspace files are shared with the Router and other Workers: preserve unrelated work and avoid interfering with changes outside your assignment. Report issues outside your assignment instead of fixing them.`;

export function composeRoleInstructions(base: string, custom?: string): string {
  const extra = custom?.trim();
  return extra ? `${base}\n\nAdditional instructions:\n${extra}` : base;
}

export function formatRouterReferences(workspaceCount: number): string {
  const lines = [
    "Link to workspace files and results in Markdown replies:",
    "- [source](eevee:file/src/main.ts#L18-L24)",
    "- [changes](eevee:file/src/main.ts?diff)",
    "- ![preview](eevee:file/chart.png)",
    "- [Ticket](eevee:t-1)",
    "- [Worker reply](eevee:w-42/m-18)",
    "The read tool opens eevee: message, worker, and ticket links to read originals. A standalone link renders as a card; an inline link renders as a chip.",
  ];
  if (workspaceCount > 1) {
    lines.push("Add ?workspace=<index-or-name> to target a specific workspace.");
  }
  return lines.join("\n");
}

export function resolveRoleExtensions(role: AgentRole, selection: RoleSelection): Extension[] {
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
  add("fit-images");
  return selected;
}

export function resolveRoleToolFilters(
  role: AgentRole,
  extensions: readonly Extension[],
  policy?: ToolsSettings,
): {
  readonly registered: ReadonlyMap<string, ToolRegistration>;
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
    registered,
    tools: remove.length > 0 ? { remove } : null,
    modelTools: modelRemove.length > 0 ? { remove: modelRemove } : null,
  };
}

export function roleTools(role: AgentRole, selection: RoleSelection) {
  const extensions = resolveRoleExtensions(role, selection);
  return { extensions, ...resolveRoleToolFilters(role, extensions, selection.toolPolicy) };
}

export function buildRoleAgent(
  filters: ReturnType<typeof roleTools>,
  options: RoleAgentOptions,
): AgentChange {
  const { model, thinkingLevel = model?.thinkingLevel, ...settings } = options;
  return {
    extensions: filters.extensions,
    tools: filters.tools,
    modelTools: filters.modelTools,
    ...settings,
    ...(model !== undefined && {
      model: model && { provider: model.provider, modelId: model.modelId },
    }),
    ...(thinkingLevel !== undefined && { thinkingLevel }),
  };
}

export function rolePromptParts(options: {
  readonly config: () => ProjectConfig;
  readonly preamble: string;
  readonly roleSections: readonly PromptSection[];
  readonly getIndex?: RouterHistoryAccess;
}): { readonly sections: PromptSection[]; readonly wraps: Wrap[] } {
  const { config } = options;
  return {
    sections: [
      dateSection(),
      section("project", () => {
        const { title, workspaces } = config();
        return [`Project: ${title}`, "Workspaces:", ...workspaces.map((dir) => `- ${dir}`)].join(
          "\n",
        );
      }),
      ...options.roleSections,
      section("shared-instructions", () => config().sharedInstructions?.trim() || undefined),
    ],
    wraps: [
      wrapUniversalRead(() => config().genui !== false, options.getIndex),
      wrapSection("preamble", (base) => ({ ...base, render: () => options.preamble })),
    ],
  };
}
