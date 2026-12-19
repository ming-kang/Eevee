import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, section, wrapSection } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import type {
  CreateTicketRequest,
  SendTicketResponse,
  Ticket,
  TicketId,
  UpdateTicketRequest,
  WorkerTarget,
} from "@eevee/protocol";
import { formatModelProfiles, type ProjectConfig } from "../project-config.ts";
import {
  composeRoleInstructions,
  DEFAULT_ROUTER_INSTRUCTIONS,
  formatRouterReferences,
  ROUTER_EXTENSION,
  ROUTER_PREAMBLE,
} from "../roles.ts";
import { routerTodayLine } from "../today-ops.ts";
import { createAskUserTool, createWithdrawQuestionTool } from "./ask-user.ts";
import { routerReportTool } from "./report.ts";
import { createRouterTicketTool } from "./router-ticket.ts";
import { createRouterWorkerTool } from "./router-worker.ts";
import { todayTool } from "./today.ts";

export type RouterTicketDeps = {
  readonly config: () => ProjectConfig;
  readonly create: (input: CreateTicketRequest, context: Context) => Promise<Ticket>;
  readonly update: (id: TicketId, input: UpdateTicketRequest, context: Context) => Promise<Ticket>;
  readonly send: (
    id: TicketId,
    target: WorkerTarget,
    content: string,
    callId: string,
    taskId: number,
    context: Context,
  ) => Promise<SendTicketResponse>;
};

export function createRouterExtension(deps: RouterTicketDeps) {
  const { config } = deps;
  return defineExtension({
    name: ROUTER_EXTENSION,
    tools: [
      createRouterTicketTool(deps),
      createRouterWorkerTool(deps),
      routerReportTool,
      todayTool,
      createAskUserTool(),
      createWithdrawQuestionTool(),
      withToolPromptMeta(
        defineTool({
          name: "end_turn",
          description:
            "End this turn without a user-visible message. Call alone when background coordination needs no update or your question is already visible. Pending work continues.",
          parameters: obj({}),
          execute: async () => ({
            output: [{ type: "text", text: "Turn ended silently." }],
            control: { terminate: true },
          }),
        }),
        { promptSnippet: "End the current turn silently after internal coordination" },
      ),
    ],
    sections: [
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
      section("model-profiles", () => formatModelProfiles(config().modelProfiles)),
      section("project-memory", () => config().memory?.trim() || undefined),
      section("today", (input, context) => routerTodayLine(input.read, context)),
    ],
    wraps: [wrapSection("preamble", (base) => ({ ...base, render: () => ROUTER_PREAMBLE }))],
  });
}
