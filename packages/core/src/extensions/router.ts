import type { Context } from "@earendil-works/chord/context";
import { defineExtension, section, wrapSection } from "@earendil-works/pi-durable";
import type {
  CreateTicketRequest,
  SendTicketResponse,
  Ticket,
  UpdateTicketRequest,
  WorkerTarget,
} from "@eevee/protocol";
import { formatModelProfiles, type ProjectConfig } from "../project-config.ts";
import { DEFAULT_ROUTER_INSTRUCTIONS, ROUTER_EXTENSION, ROUTER_PREAMBLE } from "../roles.ts";
import { routerTodayLine } from "../today-ops.ts";
import { createAskUserTool } from "./ask-user.ts";
import { routerReportTool } from "./report.ts";
import { createRouterTicketTool } from "./router-ticket.ts";
import { createRouterWorkerTool } from "./router-worker.ts";
import { todayTool } from "./today.ts";

export type RouterTicketDeps = {
  readonly config: () => ProjectConfig;
  readonly create: (input: CreateTicketRequest, context: Context) => Promise<Ticket>;
  readonly update: (id: string, input: UpdateTicketRequest, context: Context) => Promise<Ticket>;
  readonly send: (
    id: string,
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
    ],
    sections: [
      section("project", () => {
        const { title, workspaces } = config();
        return [`Project: ${title}`, "Workspaces:", ...workspaces.map((dir) => `- ${dir}`)].join(
          "\n",
        );
      }),
      section(
        "router-role",
        () => (config().routerInstructions ?? DEFAULT_ROUTER_INSTRUCTIONS).trim() || undefined,
      ),
      section("model-profiles", () => formatModelProfiles(config().modelProfiles)),
      section("project-memory", () => config().memory?.trim() || undefined),
      section("today", (input, context) => routerTodayLine(input.read, context)),
    ],
    wraps: [wrapSection("preamble", (base) => ({ ...base, render: () => ROUTER_PREAMBLE }))],
  });
}
