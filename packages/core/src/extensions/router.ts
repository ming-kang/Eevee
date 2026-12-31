import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  type Extension,
  GenerationTask,
  hook,
  section,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type {
  Actor,
  CloseWorkerResponse,
  SendTicketResponse,
  TicketId,
  WorkerId,
  WorkerTarget,
  Workspace,
} from "@eevee/protocol";
import type { TicketChange } from "../docs.ts";
import { guideIndex } from "../guides.ts";
import { routerHistoryTool } from "../history/router.ts";
import { formatWorkerProfiles } from "../project-config.ts";
import { formatRouterReferences, ROUTER_EXTENSION, rolePromptParts } from "../roles.ts";
import type { RouterTicketCommand } from "../ticket-changes.ts";
import { createAskUserTool, createWithdrawQuestionTool } from "./ask-user.ts";
import { endTurnTool } from "./end-turn.ts";
import type { ReadDeps } from "./router-read.ts";
import { createRouterTicketTool } from "./router-ticket.ts";
import { createRouterWorkerTool } from "./router-worker.ts";

export type RouterTicketDeps = ReadDeps & {
  readonly onRequest?: (workspaces: readonly Workspace[], context: Context) => Promise<void>;
  readonly mutate: (
    command: RouterTicketCommand,
    taskId: number,
    context: Context,
  ) => Promise<TicketChange>;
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
  extraTasks: NonNullable<Extension["tasks"]> = [],
) {
  const { config, getIndex } = deps;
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
      endTurnTool,
      ...(getIndex ? [routerHistoryTool(getIndex)] : []),
    ],
    ...rolePromptParts({
      ...deps,
      role: "router",
      onWorkspaces: (workspaces) => {
        promptWorkspaces = workspaces;
      },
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
