import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  type Extension,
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
} from "@eevee/protocol";
import type { TicketChange } from "../docs.ts";
import { guideIndex } from "../guides.ts";
import { routerHistoryTool } from "../history/router.ts";
import { formatWorkerProfiles } from "../project-config.ts";
import {
  formatRouterReferences,
  ROUTER_EXTENSION,
  type RoleDeps,
  rolePromptParts,
} from "../roles.ts";
import type { RouterTicketCommand } from "../ticket-changes.ts";
import { createAskUserTool, createWithdrawQuestionTool } from "./ask-user.ts";
import { endTurnTool } from "./end-turn.ts";
import { createLocalPathTool } from "./local-path.ts";
import { createRouterTicketTool } from "./router-ticket.ts";
import { createRouterWorkerTool } from "./router-worker.ts";

export type RouterTicketDeps = RoleDeps & {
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
  const genui = () => config().genui !== false;
  return defineExtension<ToolRegistration>({
    name: ROUTER_EXTENSION,
    tasks: extraTasks,
    tools: [
      createRouterTicketTool(deps),
      createRouterWorkerTool(deps),
      createAskUserTool(),
      createWithdrawQuestionTool(),
      endTurnTool,
      createLocalPathTool(deps),
      ...(getIndex ? [routerHistoryTool(getIndex)] : []),
    ],
    ...rolePromptParts({
      ...deps,
      role: "router",
      roleSections: [
        section("references", () =>
          formatRouterReferences(config().workspaces.at(0)?.key ?? "work"),
        ),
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
