import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineTool,
  type Extension,
  GenerationTask,
  hook,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type {
  Actor,
  CloseWorkerResponse,
  SendTicketResponse,
  Ticket,
  TicketId,
  TicketTextEditRequest,
  WorkerId,
  WorkerTarget,
  Workspace,
} from "@eevee/protocol";
import { guideIndex } from "../guides.ts";
import type { RouterHistoryAccess } from "../history/records.ts";
import { routerHistoryTool } from "../history/router.ts";
import { formatWorkerProfiles, type ProjectConfig } from "../project-config.ts";
import { formatRouterReferences, ROUTER_EXTENSION, rolePromptParts } from "../roles.ts";
import type { CreateTicketInput } from "../ticket-ops.ts";
import { createAskUserTool, createWithdrawQuestionTool } from "./ask-user.ts";
import type { OpenInputAsset } from "./router-read.ts";
import { createRouterTicketTool } from "./router-ticket.ts";
import { createRouterWorkerTool } from "./router-worker.ts";

export type RouterTicketDeps = {
  readonly config: () => ProjectConfig;
  readonly openAsset?: OpenInputAsset | undefined;
  readonly onRequest?: (workspaces: readonly Workspace[], context: Context) => Promise<void>;
  readonly create: (input: CreateTicketInput, context: Context) => Promise<Ticket>;
  readonly open: (id: TicketId, by: Actor, context: Context) => Promise<Ticket>;
  readonly edit: (id: TicketId, input: TicketTextEditRequest, context: Context) => Promise<Ticket>;
  readonly close: (id: TicketId, by: Actor, context: Context) => Promise<Ticket>;
  readonly closeWorker: (
    workerId: WorkerId,
    by: Actor,
    context: Context,
    options?: { readonly stopTasks?: boolean },
  ) => Promise<CloseWorkerResponse>;
  readonly send: (
    id: TicketId,
    target: WorkerTarget,
    content: string,
    taskId: number,
    context: Context,
  ) => Promise<SendTicketResponse>;
};

export function createRouterExtension(
  deps: RouterTicketDeps,
  getIndex?: RouterHistoryAccess,
  extraTasks: NonNullable<Extension["tasks"]> = [],
) {
  const { config } = deps;
  let promptWorkspaces: readonly Workspace[] = [];
  const genui = () => config().genui !== false;
  return defineExtension<ToolRegistration>({
    name: ROUTER_EXTENSION,
    tasks: extraTasks,
    hooks: [
      hook(GenerationTask, {
        async beforeRequest(_request, _api, context) {
          await deps.onRequest?.(promptWorkspaces, context);
          return undefined;
        },
      }),
    ],
    tools: [
      createRouterTicketTool(deps),
      createRouterWorkerTool(deps),
      createAskUserTool(),
      createWithdrawQuestionTool(),
      defineTool({
        name: "end_turn",
        callers: ["model"],
        description:
          "End silently when the user needs no update. Call alone. Pending work continues.",
        parameters: obj({}),
        execute: async () => ({
          output: [{ type: "text", text: "Turn ended silently." }],
          control: { terminate: true },
        }),
      }),
      ...(getIndex ? [routerHistoryTool(getIndex)] : []),
    ],
    ...rolePromptParts({
      config,
      role: "router",
      onWorkspaces: (workspaces) => {
        promptWorkspaces = workspaces;
      },
      getIndex,
      openAsset: deps.openAsset,
      roleSections: [
        section("references", () => formatRouterReferences(config().workspaces.length)),
        section("guides", ({ agent }) => (genui() ? guideIndex(agent.tools) : undefined)),
        section("model-profiles", ({ agent }) =>
          agent.tools.some((tool) => tool.name === "worker")
            ? formatWorkerProfiles(config().modelSlots?.workers)
            : undefined,
        ),
      ],
    }),
  });
}
