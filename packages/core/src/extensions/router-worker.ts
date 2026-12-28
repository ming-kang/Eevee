import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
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
import { DEFAULT_TRACE_TURNS, MAX_TRACE_TURNS, workerTraceInTx } from "../worker-trace.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const workerParameters = obj({
  action: StringEnum(["start", "send", "close", "trace"] as const, {
    description:
      "start needs ticketId, title, prompt; send needs workerId, message; close/trace need workerId.",
  }),
  ticketId: opt({
    ...TicketId.schema,
    description: "start: open Ticket ID (e.g. t-1).",
  }),
  title: opt(WorkerTitleSchema),
  prompt: opt(
    str({
      minLength: 1,
      description: "start: assignment and write boundaries.",
    }),
  ),
  profile: opt(
    str({
      minLength: 1,
      description: "start: configured Worker preset, required unless the Ticket has one.",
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
  turns: opt(
    int({
      minimum: 1,
      maximum: MAX_TRACE_TURNS,
      description: `trace: recent turns to show (default ${DEFAULT_TRACE_TURNS}).`,
    }),
  ),
  offset: opt(
    int({
      minimum: 0,
      description: "trace: recent turns to skip when paging back.",
    }),
  ),
});

const workerInput = union([
  obj({
    action: lit("start"),
    ticketId: TicketId.schema,
    title: WorkerTitleSchema,
    prompt: str({ minLength: 1 }),
    profile: opt(WorkerProfileSchema),
  }),
  obj({ action: lit("send"), workerId: WorkerId.schema, message: str({ minLength: 1 }) }),
  obj({ action: lit("close"), workerId: WorkerId.schema, stopTasks: opt(bool()) }),
  obj({
    action: lit("trace"),
    workerId: WorkerId.schema,
    turns: opt(int({ minimum: 1, maximum: MAX_TRACE_TURNS })),
    offset: opt(int({ minimum: 0 })),
  }),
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
  trace: opt(
    obj({
      offset: int(),
      returned: int(),
      hasMore: bool(),
    }),
  ),
});

const DISPATCH_MEMO = "eevee.worker-dispatch";

type DispatchMemo = { workerId: WorkerId; ticketId: TicketId };

function startedWorker(details: DispatchMemo) {
  return {
    ...toolResult(`Started Worker ${details.workerId} on ${details.ticketId}.`, details),
    details,
  };
}

function describeWorkerParameterError(args: Record<string, unknown>): string {
  switch (args.action) {
    case "start":
      return "start requires ticketId, title, and prompt (optional profile) without workerId, message, turns, or offset.";
    case "close":
      return "close requires workerId with optional stopTasks (boolean) and no other fields.";
    case "trace":
      return `trace requires workerId with optional turns (1-${MAX_TRACE_TURNS}) and offset (>= 0).`;
    case "send":
      return "send requires only workerId and message.";
    default:
      return "Use start, send, close, or trace with the fields for that action.";
  }
}

export function createRouterWorkerTool(deps: Pick<RouterTicketDeps, "send" | "closeWorker">) {
  return defineTool({
    name: "worker",
    replay: "safe",
    callers: ["model"],
    description:
      "Start a Worker on an open Ticket. Replies arrive automatically; no polling needed. Send guidance to continue the same conversation, including after failure. Trace reads recent activity without waking the Worker. Close permanently stops a Worker and discards unread guidance.",
    parameters: workerParameters,
    structuredOutputSchema: workerResult,
    execute: async (args, api, context) => {
      try {
        const parsed = validateWithSchema(workerInput, args);
        if (!parsed.ok) return toolErrorResult(describeWorkerParameterError(args));
        const input = parsed.value;
        if (input.action === "start") {
          const remembered = await api.memo<DispatchMemo>(DISPATCH_MEMO, context);
          if (remembered) return startedWorker(remembered);
          const { action, ticketId, prompt, ...worker } = input;
          const sent = await deps.send(
            ticketId,
            { kind: action, ...worker },
            prompt,
            api.taskId,
            context,
          );
          const saved = await api.memo<DispatchMemo>(
            DISPATCH_MEMO,
            { workerId: sent.workerId, ticketId: sent.ticket.id },
            context,
          );
          return startedWorker(saved);
        }
        if (input.action === "trace") {
          const owner = await workerForId(api, input.workerId, context);
          if (!owner) return toolErrorResult(`Unknown Worker ${input.workerId}.`);
          const { ticket, worker } = owner;
          const trace = await api.commit(
            (tx) =>
              workerTraceInTx(tx, ticket.id, worker, {
                turns: input.turns,
                offset: input.offset,
              }),
            context,
          );
          return toolResult(trace.text, {
            workerId: input.workerId,
            ticketId: ticket.id,
            trace: trace.meta,
          });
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
        const remembered = await api.memo<DispatchMemo>(DISPATCH_MEMO, context);
        if (remembered) {
          return toolResult(
            `Sent to Worker ${remembered.workerId} on ${remembered.ticketId}.`,
            remembered,
          );
        }
        const sent = await deps.send(
          owner.ticket.id,
          { kind: "send", workerId: input.workerId },
          input.message,
          api.taskId,
          context,
        );
        const saved = await api.memo<DispatchMemo>(
          DISPATCH_MEMO,
          { workerId: sent.workerId, ticketId: sent.ticket.id },
          context,
        );
        return toolResult(`Sent to Worker ${saved.workerId} on ${saved.ticketId}.`, saved);
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  });
}
