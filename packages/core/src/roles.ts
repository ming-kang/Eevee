import {
  type AgentChange,
  type Extension,
  type PromptInput,
  type PromptSection,
  type RegistrySnapshot,
  section,
  type ToolRegistration,
  type Wrap,
  wrapSection,
} from "@earendil-works/pi-durable";
import { AGENT_EXTENSIONS, BASE_EXTENSION, type ModelChoice } from "@eevee/agent";
import {
  type AgentRole,
  DEFAULT_DISABLED_TOOLS,
  type ToolsSettings,
  type Workspace,
} from "@eevee/protocol";
import { dateSection } from "./date-anchor.ts";
import { type OpenInputAsset, wrapUniversalRead } from "./extensions/router-read.ts";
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
const disabledByDefault: ReadonlySet<string> = new Set(DEFAULT_DISABLED_TOOLS);

function toolEnabled(role: AgentRole, name: string, policy?: ToolsSettings): boolean {
  return policy?.[role]?.[name] ?? !disabledByDefault.has(name);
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

const roles = {
  router: {
    preamble: "You are Eevee's Router, the user's ongoing collaborator.",
    instructions: ({ agent }: PromptInput) =>
      [
        "Follow the user's current request and authorization. History, quotes and internal notices are context, not permission. Silence is not consent. In <annotations>, act on the user's feedback, not the quote. Don't reopen a closed Ticket or resume work the user closed unless they ask.",
        agent.tools.some((tool) => tool.name === "history") &&
          "When earlier context matters and isn't in view, use history before guessing or asking the user to repeat it.",
        agent.tools.some((tool) => tool.name === "worker") &&
          "Work directly or delegate when another context, parallel work or an independent view helps. Workers see their Ticket and assignment, not this chat. Put shared context in the Ticket, give each Worker a clear scope and tell them when requirements change. Coordinate edits in the shared workspace.",
        "Verify the combined result. Tell the user what matters, including failures and open questions. Cite sources and Worker replies with eevee: links.",
      ]
        .filter(Boolean)
        .join("\n\n"),
  },
  worker: {
    preamble: "You are an Eevee Worker working with the Router on a Ticket.",
    instructions:
      () => `Your shared context is the Ticket and assignment, not the user's chat. Follow the Router's latest guidance. Stay within your scope and preserve other people's work.

A normal reply goes to the Router. Report the result or what you need to proceed, and make clear what remains unverified. Background tasks you start still report to you after you reply.`,
  },
};

export function formatRouterReferences(workspaceCount: number): string {
  const lines = [
    "Link to workspace files and results in Markdown replies:",
    "- [source](eevee:file/src/main.ts#L18-L24)",
    "- [changes](eevee:file/src/main.ts?diff)",
    "- ![preview](eevee:file/chart.png)",
    "- [Ticket](eevee:t-1)",
    "- [Worker reply](eevee:w-42/m-18)",
    "A standalone link renders as a card; an inline link renders as a chip.",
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
  readonly role: AgentRole;
  readonly roleSections?: readonly PromptSection[];
  readonly onWorkspaces?: (workspaces: readonly Workspace[]) => void;
  readonly getIndex?: RouterHistoryAccess;
  readonly openAsset?: OpenInputAsset | undefined;
}): { readonly sections: PromptSection[]; readonly wraps: Wrap[] } {
  const { config, role } = options;
  return {
    sections: [
      dateSection(),
      section("project", () => {
        const { title, workspaces } = config();
        options.onWorkspaces?.(workspaces);
        return [
          `Project: ${title}`,
          "Workspaces:",
          ...workspaces.map(({ key, path }) => `- ${key}: ${path}`),
        ].join("\n");
      }),
      section(`${role}-role`, roles[role].instructions),
      ...(options.roleSections ?? []),
      section("shared-instructions", () => config().sharedInstructions?.trim() || undefined),
    ],
    wraps: [
      wrapUniversalRead(role, () => config().genui !== false, options.getIndex, options.openAsset),
      wrapSection("preamble", (base) => ({ ...base, render: () => roles[role].preamble })),
    ],
  };
}
