import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import {
  BackgroundTaskId,
  BackgroundTaskStatusSchema,
  TicketId,
  validateWithSchema,
  WorkerId,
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
      description:
        "start: assignment, relevant context, and write boundaries. Workers see the Ticket and this prompt, not your chat with the user.",
    }),
  ),
  profile: opt(
    str({
      minLength: 1,
      description:
        "start: model profile ID (defaults to the Ticket profile; a model profile is required).",
    }),
  ),
  workerId: opt({
    ...WorkerId.schema,
    description: "Target Worker ID (e.g. w-42) for send, close, or trace.",
  }),
  message: opt(
    str({
      minLength: 1,
      description:
        "send: guidance, answer, or follow-up delivered as a normal Router message in that Worker's conversation.",
    }),
  ),
  stopTasks: opt(
    bool({
      description:
        "close: cancel running and queued background tasks and close immediately without completion notices. Omit to refuse close while background tasks are active.",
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
    profile: opt(str({ minLength: 1 })),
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
    description:
      'Delegate and steer Workers on an open Ticket. start creates a Worker; its reply arrives later as a notice, so don\'t poll. send messages a running, idle, or failed open Worker in the same conversation to steer it, answer a message_router note, or give guidance after a failure (failed runs do not retry until you send guidance). Workers stay open after replying or failing. Background task results go back to whoever started them, even after that Worker replies. close permanently stops one Worker, even mid-run, and is refused with closed: false and reason background_tasks_active (plus task details) while background tasks run or queue, unless stopTasks: true cancels them without completion notices. Closed Workers never reopen; cleanup continues after close returns. Use ticket close to finish a Ticket rather than closing idle Workers one by one. trace shows recent turns without waking the Worker. Inspect state, tasks, failure, and latest reply with read({ path: "eevee:w-N" }); find past exchanges with history search.',
    parameters: workerParameters,
    structuredOutputSchema: workerResult,
    execute: async (args, api, context) => {
      try {
        const parsed = validateWithSchema(workerInput, args);
        if (!parsed.ok) return toolErrorResult(describeWorkerParameterError(args));
        const input = parsed.value;
        if (input.action === "start") {
          const remembered = await api.memo<DispatchMemo>(DISPATCH_MEMO, context);
          if (remembered) {
            return toolResult(
              `Started Worker ${remembered.workerId} on ${remembered.ticketId}. Its reply arrives as a notice; don't poll.`,
              remembered,
            );
          }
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
          return toolResult(
            `Started Worker ${saved.workerId} on ${saved.ticketId}. Its reply arrives as a notice; don't poll.`,
            saved,
          );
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
              `Worker ${input.workerId} on ${ticket.id} stays open with ${tasks.length} active background task(s):`,
              ...tasks.map((task) => `- ${task.id} [${task.status}] ${task.command}`),
              "Ask the Worker with worker send to stop unnecessary tasks or explain why they are needed, then retry close. Or pass stopTasks: true to cancel them without completion notices and close now.",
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
