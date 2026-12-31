import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, lit, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import {
  BackgroundTaskId,
  BackgroundTaskStatusSchema,
  TicketId,
  validateWithSchema,
  WorkerId,
  WorkerProfileSchema,
  WorkerTitleSchema,
} from "@eevee/protocol";
import { workerForId } from "../ticket-store.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const workerParameters = obj({
  action: StringEnum(["start", "send", "close"] as const, {
    description:
      "start needs ticketId, title, prompt, profile; send needs workerId, message; close needs workerId.",
  }),
  ticketId: opt({
    ...TicketId.schema,
    description: "start: open Ticket ID (e.g. t-1).",
  }),
  title: opt(WorkerTitleSchema),
  cwd: opt(
    str({
      minLength: 1,
      description:
        "start: initial directory for local tools and relative links, e.g. eevee:ws-2/src/. Defaults to eevee:work/.",
    }),
  ),
  prompt: opt(
    str({
      minLength: 1,
      description: "start: goal, context, boundaries and deliverables.",
    }),
  ),
  profile: opt(
    str({
      minLength: 1,
      description: "Required for start only: choose an available Worker profile.",
    }),
  ),
  workerId: opt({
    ...WorkerId.schema,
    description: "Worker ID, e.g. w-42.",
  }),
  message: opt(str({ minLength: 1, description: "send: guidance for the Worker." })),
  stopTasks: opt(
    bool({
      description:
        "close: cancel active tasks without completion notices. Omit to keep the Worker open while tasks run.",
    }),
  ),
});

const workerInput = union([
  obj({
    action: lit("start"),
    ticketId: TicketId.schema,
    title: WorkerTitleSchema,
    prompt: str({ minLength: 1 }),
    profile: WorkerProfileSchema,
    cwd: opt(str({ minLength: 1 })),
  }),
  obj({ action: lit("send"), workerId: WorkerId.schema, message: str({ minLength: 1 }) }),
  obj({ action: lit("close"), workerId: WorkerId.schema, stopTasks: opt(bool()) }),
]);

const workerResult = obj({
  workerId: WorkerId.schema,
  ticketId: TicketId.schema,
  closed: opt(bool()),
  reason: opt(oneOf(["background_tasks_active"])),
  tasks: opt(
    arr(
      obj({
        id: BackgroundTaskId.schema,
        status: BackgroundTaskStatusSchema,
        command: str(),
        workerId: opt(WorkerId.schema),
      }),
    ),
  ),
});

function assignedWorker(details: { workerId: WorkerId; ticketId: TicketId }) {
  return {
    ...toolResult(`Assigned Worker ${details.workerId} to ${details.ticketId}.`, details),
    details,
  };
}

function describeWorkerParameterError(args: Record<string, unknown>): string {
  switch (args.action) {
    case "start":
      return "start requires ticketId, title, prompt, and profile. Only cwd is optional.";
    case "close":
      return "close requires workerId with optional stopTasks (boolean) and no other fields.";
    case "send":
      return "send requires only workerId and message.";
    default:
      return "Use start, send, or close with the fields for that action.";
  }
}

export function createRouterWorkerTool(deps: Pick<RouterTicketDeps, "send" | "closeWorker">) {
  return defineTool({
    name: "worker",
    replay: "safe",
    callers: ["model"],
    description:
      "Start a Worker or continue with someone who knows the work. Workers assigned to the same Ticket in one turn normally report back together. They can also message you while working. Close permanently stops a Worker and discards unread guidance.",
    parameters: workerParameters,
    structuredOutputSchema: workerResult,
    execute: async (args, api, context) => {
      try {
        const parsed = validateWithSchema(workerInput, args);
        if (!parsed.ok) return toolErrorResult(describeWorkerParameterError(args));
        const input = parsed.value;
        if (input.action === "start") {
          const { action, ticketId, prompt, ...worker } = input;
          const sent = await deps.send(
            ticketId,
            { kind: action, ...worker },
            prompt,
            api.taskId,
            context,
          );
          return assignedWorker({ workerId: sent.workerId, ticketId: sent.ticket.id });
        }
        if (input.action === "close") {
          const result = await deps.closeWorker(input.workerId, "router", context, {
            ...(input.stopTasks === undefined ? {} : { stopTasks: input.stopTasks }),
          });
          const ticket = result.ticket;
          if (!result.closed) {
            const tasks = result.tasks ?? [];
            const lines = [
              `closed: false`,
              `reason: background_tasks_active`,
              `Worker ${input.workerId} on ${ticket.id} remains open:`,
              ...tasks.map((task) => `- ${task.id} [${task.status}] ${task.command}`),
            ];
            return toolResult(lines.join("\n"), {
              workerId: input.workerId,
              ticketId: ticket.id,
              closed: false,
              reason: "background_tasks_active",
              tasks,
            });
          }
          return toolResult(`Closed Worker ${input.workerId} on ${ticket.id}.`, {
            workerId: input.workerId,
            ticketId: ticket.id,
            closed: true,
          });
        }
        const owner = await workerForId(api, input.workerId, context);
        if (!owner) return toolErrorResult(`Unknown Worker ${input.workerId}.`);
        const sent = await deps.send(
          owner.ticket.id,
          { kind: "send", workerId: input.workerId },
          input.message,
          api.taskId,
          context,
        );
        const details = { workerId: sent.workerId, ticketId: sent.ticket.id };
        return toolResult(`Sent to Worker ${details.workerId} on ${details.ticketId}.`, details);
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });
}
