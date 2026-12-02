import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineExtension,
  type EntryRecord,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import type { TaskManager } from "@eevee/agent";
import type { ProjectId } from "@eevee/protocol";
import { formatProjectOverview } from "../format.ts";
import { formatModelProfiles, type ResolvedProjectConfig } from "../project-config.ts";
import { DEFAULT_ROUTER_INSTRUCTIONS, ROUTER_EXTENSION, ROUTER_PREAMBLE } from "../roles.ts";
import type { TicketLauncher } from "../ticket-launcher.ts";
import { readProjectState } from "../views.ts";
import { createAskUserTool } from "./ask-user.ts";
import {
  createRouterTicketTool,
  DEFAULT_TRANSCRIPT_LIMIT,
  MAX_TRANSCRIPT_LIMIT,
  type RouterTicketAction,
} from "./router-ticket-tool.ts";

export { DEFAULT_TRANSCRIPT_LIMIT, MAX_TRANSCRIPT_LIMIT, type RouterTicketAction };

export type RouterExtensionDeps = {
  readonly projectId: ProjectId;
  readonly config: () => ResolvedProjectConfig;
  readonly launcher: TicketLauncher;
  readonly tasks: TaskManager;
  readonly readEntries: (
    conversationId: ConversationId,
    limit: number,
    context: Context,
  ) => Promise<readonly EntryRecord[]>;
};

export function createRouterExtension(deps: RouterExtensionDeps) {
  const { projectId, config } = deps;
  const ticketTool = createRouterTicketTool({
    projectId,
    launcher: deps.launcher,
    taskManager: deps.tasks,
    readEntries: deps.readEntries,
  });

  const askUser = createAskUserTool();

  const projectSection = section("project", () => {
    const { title, workspaces } = config();
    return [`Project: ${title}`, "Workspaces:", ...workspaces.map((dir) => `- ${dir}`)].join("\n");
  });

  const routerRoleSection = section("router-role", () => {
    const text = (config().routerInstructions ?? DEFAULT_ROUTER_INSTRUCTIONS).trim();
    return text ? text : undefined;
  });

  const projectOverviewSection = section("project-overview", async (input, context) => {
    const state = await readProjectState(input.read, projectId, 0, context, deps.tasks);
    return formatProjectOverview(state);
  });

  const modelProfilesSection = section("model-profiles", () => {
    const text = formatModelProfiles(config().modelProfiles)?.trim();
    return text ? text : undefined;
  });

  const projectMemorySection = section("project-memory", () => {
    const text = config().memory?.trim();
    return text ? text : undefined;
  });

  return defineExtension({
    name: ROUTER_EXTENSION,
    tools: [ticketTool, askUser],
    sections: [
      projectSection,
      routerRoleSection,
      modelProfilesSection,
      projectMemorySection,
      projectOverviewSection,
    ],
    wraps: [
      wrapSection("preamble", (base) => ({
        ...base,
        render: () => ROUTER_PREAMBLE,
      })),
    ],
  });
}
