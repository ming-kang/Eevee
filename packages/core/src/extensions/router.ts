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
} from "@eevee/protocol";
import { guideIndex } from "../guides.ts";
import type { RouterHistoryAccess } from "../history/records.ts";
import { routerHistoryTool } from "../history/router.ts";
import { formatModelProfiles, type ProjectConfig } from "../project-config.ts";
import {
  composeRoleInstructions,
  DEFAULT_ROUTER_INSTRUCTIONS,
  formatRouterReferences,
  ROUTER_EXTENSION,
  ROUTER_PREAMBLE,
  rolePromptParts,
} from "../roles.ts";
import type { CreateTicketInput } from "../ticket-ops.ts";
import { createAskUserTool, createWithdrawQuestionTool } from "./ask-user.ts";
import { createRouterTicketTool } from "./router-ticket.ts";
import { createRouterWorkerTool } from "./router-worker.ts";

export type RouterTicketDeps = {
  readonly config: () => ProjectConfig;
  readonly onRequest?: (workspaces: readonly string[], context: Context) => Promise<void>;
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
  let promptWorkspaces: readonly string[] = [];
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
        description:
          "End this turn silently without sending a message to the user. Call alone when routine coordination needs no update or an ask_user question is already visible. Pending work continues.",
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
      preamble: ROUTER_PREAMBLE,
      onWorkspaces: (workspaces) => {
        promptWorkspaces = workspaces;
      },
      getIndex,
      roleSections: [
        section("router-role", () =>
          composeRoleInstructions(DEFAULT_ROUTER_INSTRUCTIONS, config().routerInstructions),
        ),
        section("references", () => formatRouterReferences(config().workspaces.length)),
        section("guides", ({ agent }) => (genui() ? guideIndex(agent.tools) : undefined)),
        section("model-profiles", () => formatModelProfiles(config().modelProfiles)),
      ],
    }),
  });
}
