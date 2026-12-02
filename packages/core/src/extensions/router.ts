import { basename } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  type CompactionSettings,
  type ConversationId,
  defineExtension,
  type EntryRecord,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import { type ModelChoice, TaskManager } from "@eevee/agent";
import type { ProjectId } from "@eevee/protocol";
import { formatProjectOverview } from "../format.ts";
import {
  DEFAULT_ROUTER_INSTRUCTIONS,
  type ModelProfileEntry,
  ROUTER_EXTENSION,
  ROUTER_PREAMBLE,
  type ToolPolicy,
} from "../roles.ts";
import type { AssertReadyFn } from "../ticket-execution.ts";
import { readProjectState } from "../views.ts";
import { createAskUserTool } from "./ask-user.ts";
import {
  createRouterTicketTool,
  DEFAULT_TRANSCRIPT_LIMIT,
  MAX_TRANSCRIPT_LIMIT,
  type RouterTicketAction,
} from "./router-ticket-tool.ts";

export { DEFAULT_TRANSCRIPT_LIMIT, MAX_TRANSCRIPT_LIMIT, type RouterTicketAction };

export type RouterProjectInfo = {
  readonly title: string;
  readonly workspaces: readonly string[];
};

export type RouterExtensionDeps = {
  readonly projectId?: ProjectId;
  readonly cwd: string | (() => string);
  readonly workerModel?: ModelChoice | (() => ModelChoice | undefined);
  readonly workerCompaction?: (
    model: ModelChoice | undefined,
  ) => CompactionSettings | null | undefined;
  readonly routerInstructions?: string | (() => string | undefined);
  readonly toolPolicy?: ToolPolicy | (() => ToolPolicy | undefined);
  readonly project?: () => RouterProjectInfo;
  readonly projectMemory?: () => string | undefined;
  readonly modelProfiles?: () => string | undefined | Promise<string | undefined>;
  readonly modelProfileList?: () =>
    | readonly ModelProfileEntry[]
    | Promise<readonly ModelProfileEntry[]>;
  readonly resolveModelProfile?: (
    profileId: string,
  ) => ModelChoice | undefined | Promise<ModelChoice | undefined>;
  readonly assertReady?: AssertReadyFn;
  readonly requestPump?: () => void;
  readonly tasks?: TaskManager;
  readonly readEntries?: (
    conversationId: ConversationId,
    limit: number,
    context: Context,
  ) => Promise<readonly EntryRecord[]>;
};

export function createRouterExtension(deps: RouterExtensionDeps) {
  const projectId = deps.projectId ?? ("project" as ProjectId);
  const resolveCwd = (): string => (typeof deps.cwd === "function" ? deps.cwd() : deps.cwd);
  const getToolPolicy = (): ToolPolicy | undefined =>
    typeof deps.toolPolicy === "function" ? deps.toolPolicy() : deps.toolPolicy;
  const profileResolver = {
    ...(deps.modelProfileList === undefined ? {} : { modelProfileList: deps.modelProfileList }),
    ...(deps.resolveModelProfile === undefined
      ? {}
      : { resolveModelProfile: deps.resolveModelProfile }),
  };
  const taskManager = deps.tasks ?? new TaskManager();
  const readEntries = deps.readEntries ?? (async () => []);

  const ticketTool = createRouterTicketTool({
    projectId,
    resolveCwd,
    ...(deps.workerModel === undefined ? {} : { workerModel: deps.workerModel }),
    ...(deps.workerCompaction === undefined ? {} : { workerCompaction: deps.workerCompaction }),
    getToolPolicy,
    profileResolver,
    ...(deps.assertReady === undefined ? {} : { assertReady: deps.assertReady }),
    ...(deps.requestPump === undefined ? {} : { requestPump: deps.requestPump }),
    taskManager,
    readEntries,
  });

  const askUser = createAskUserTool();

  const projectSection = section("project", () => {
    const cwd = resolveCwd();
    const info = deps.project?.() ?? {
      title: basename(cwd) || cwd,
      workspaces: [cwd],
    };
    const dirs = info.workspaces.length > 0 ? info.workspaces : [cwd];
    return [`Project: ${info.title}`, "Workspaces:", ...dirs.map((dir) => `- ${dir}`)].join("\n");
  });

  const routerRoleSection = section("router-role", () => {
    const raw =
      typeof deps.routerInstructions === "function"
        ? deps.routerInstructions()
        : deps.routerInstructions;
    const text = (raw ?? DEFAULT_ROUTER_INSTRUCTIONS).trim();
    return text ? text : undefined;
  });

  const projectOverviewSection = section("project-overview", async (input, context) => {
    const state = await readProjectState(input.read, projectId, 0, context, taskManager);
    return formatProjectOverview(state);
  });

  const modelProfilesSection = section("model-profiles", async () => {
    const text = (await deps.modelProfiles?.())?.trim();
    return text ? text : undefined;
  });

  const projectMemorySection = section("project-memory", () => {
    const text = deps.projectMemory?.()?.trim();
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
