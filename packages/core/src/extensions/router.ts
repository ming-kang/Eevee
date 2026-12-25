import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineTool,
  type Extension,
  section,
  type ToolRegistration,
  wrapSection,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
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
import { dateSection } from "../date-anchor.ts";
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
} from "../roles.ts";
import { TicketAnchorTask } from "../ticket-anchor.ts";
import type { CreateTicketInput } from "../ticket-ops.ts";
import { WorkerReportTask } from "../worker-report.ts";
import { createAskUserTool, createWithdrawQuestionTool } from "./ask-user.ts";
import { wrapUniversalRead } from "./router-read.ts";
import { createRouterTicketTool } from "./router-ticket.ts";
import { createRouterWorkerTool } from "./router-worker.ts";

export type RouterTicketDeps = {
  readonly config: () => ProjectConfig;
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
  const genui = () => config().genui !== false;
  return defineExtension<ToolRegistration>({
    name: ROUTER_EXTENSION,
    tasks: [TicketAnchorTask, WorkerReportTask, ...extraTasks],
    tools: [
      createRouterTicketTool(deps),
      createRouterWorkerTool(deps),
      createAskUserTool(),
      createWithdrawQuestionTool(),
      withToolPromptMeta(
        defineTool({
          name: "end_turn",
          description:
            "End this turn without sending a message to the user. Call alone when routine coordination needs no update or an ask_user question is already visible. Pending work continues.",
          parameters: obj({}),
          execute: async () => ({
            output: [{ type: "text", text: "Turn ended silently." }],
            control: { terminate: true },
          }),
        }),
        { promptSnippet: "End this turn silently when no user reply is needed" },
      ),
      ...(getIndex ? [routerHistoryTool(getIndex)] : []),
    ],
    sections: [
      dateSection(),
      section("project", () => {
        const { title, workspaces } = config();
        return [`Project: ${title}`, "Workspaces:", ...workspaces.map((dir) => `- ${dir}`)].join(
          "\n",
        );
      }),
      section("router-role", () =>
        composeRoleInstructions(DEFAULT_ROUTER_INSTRUCTIONS, config().routerInstructions),
      ),
      section("references", () => formatRouterReferences(config().workspaces.length)),
      section("guides", ({ agent }) => (genui() ? guideIndex(agent.tools) : undefined)),
      section("model-profiles", () => formatModelProfiles(config().modelProfiles)),
      section("shared-instructions", () => config().sharedInstructions?.trim() || undefined),
    ],
    wraps: [
      wrapUniversalRead(genui, getIndex),
      wrapSection("preamble", (base) => ({ ...base, render: () => ROUTER_PREAMBLE })),
    ],
  });
}
