import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, oneOf, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  BackgroundTaskId,
  BackgroundTaskStatusSchema,
  TicketId,
  TicketWorkerActivitySchema,
  validateWithSchema,
  WorkerId,
  WorkerTitleSchema,
} from "@eevee/protocol";
import { WorkerRunDoc, WorkerWakeQueueDoc } from "../docs.ts";
import { workerReplyLink, workerTextInTx } from "../router-tickets.ts";
import { workerResultInTx } from "../ticket-results.ts";
import { workerForId, workerInTx } from "../ticket-store.ts";
import { workerConversationId } from "../ticket-workers.ts";
import { inboxHasPendingInput, workerActivityFromState } from "../views.ts";
import { DEFAULT_TRACE_TURNS, MAX_TRACE_TURNS, workerTraceInTx } from "../worker-trace.ts";
import type { RouterTicketDeps } from "./router.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

const workerParameters = obj({
  action: StringEnum(["start", "send", "close", "read", "trace"] as const, {
    description: "start needs ticketId, title, and prompt; close/read/send need workerId.",
  }),
  ticketId: opt({
    ...TicketId.schema,
    description: "start: Ticket to work on, e.g. t-1 (must be open).",
  }),
  title: opt(WorkerTitleSchema),
  prompt: opt(
    str({
      minLength: 1,
      description:
        "start: this Worker's part and boundaries. Workers get the Ticket Markdown and not this chat.",
    }),
  ),
  profile: opt(
    str({
      minLength: 1,
      description:
        "start: model profile ID (default: the Ticket's profile; one of them is required).",
    }),
  ),
  workerId: opt({
    ...WorkerId.schema,
    description: "send, close, read, trace: Worker ID, e.g. w-42.",
  }),
  message: opt(
    str({
      minLength: 1,
      description:
        "send: guidance, an answer to its question, or follow-up for an idle or failed open Worker.",
    }),
  ),
  stopTasks: opt(
    bool({
      description:
        "close: skip the background task precheck and close at once (closedAt in the same commit) through the same durable cleanup that stops the current run, cancels all running and queued background tasks without completion notices, and continues across restarts. Omit for normal close, which is refused only when active background tasks exist.",
    }),
  ),
  turns: opt(
    int({
      minimum: 1,
      maximum: MAX_TRACE_TURNS,
      description: `trace: number of recent turns (default ${DEFAULT_TRACE_TURNS}).`,
    }),
  ),
  offset: opt(
    int({
      minimum: 0,
      description: "trace: newest turns to skip when paging back.",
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
  obj({ action: lit("read"), workerId: WorkerId.schema }),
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
  activity: opt(TicketWorkerActivitySchema),
  summary: opt(str()),
  reply: opt(str()),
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
      totalTurns: int(),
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
    case "read":
      return "read requires only workerId.";
    case "close":
      return "close requires workerId with optional stopTasks (boolean) and no other fields.";
    case "trace":
      return `trace requires workerId with optional turns (1-${MAX_TRACE_TURNS}) and offset (>= 0).`;
    case "send":
      return "send requires only workerId and message.";
    default:
      return "Use start with ticketId, title and prompt; send with workerId and message; close or read with workerId; or trace with workerId and optional turns/offset.";
  }
}

export function createRouterWorkerTool(deps: Pick<RouterTicketDeps, "send" | "closeWorker">) {
  return withToolPromptMeta(
    defineTool({
      name: "worker",
      replay: "safe",
      description:
        "Manage Workers on a Ticket. start assigns a new Worker on an open Ticket. send steers a running Worker, answers its question, or resumes an idle/failed open Worker in the same conversation. Workers stay open after replying or failing until closed. Background tasks belong to their creator conversation: Worker replies never detach them, and results steer back into the creator's next model turn (to Router for Router tasks); a failed Worker keeps task results in context without auto-rerunning until you send a message. close { workerId } permanently closes a Worker whenever it has no active background tasks, even mid-run or while waiting on ask_router (durable cleanup ends the current run); only active background tasks refuse it with closed: false, reason background_tasks_active, and task details, leaving the Worker unchanged. close { workerId, stopTasks: true } skips that precheck and closes through the exact same durable cleanup path, which cancels all running and queued background tasks without completion notices and resumes after Engine restarts (cleanup may still be finishing after close returns). read shows activity, failure, and full latest reply text with its eevee:w-N/m-M link, even when closed. trace shows recent turns without waking it.",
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
          if (input.action === "read") {
            return await api.commit(async (tx) => {
              const current = await workerInTx(tx, input.workerId);
              if (!current) return toolErrorResult(`Unknown Worker ${input.workerId}.`);
              const { ticket, worker } = current;
              const conversationId = workerConversationId(worker.id);
              const [live, state, queue, inbox] = await Promise.all([
                tx.doc(LiveDoc, conversationId),
                tx.doc(WorkerRunDoc, conversationId),
                tx.doc(WorkerWakeQueueDoc),
                tx.doc(InboxDoc, conversationId),
              ]);
              const activity = workerActivityFromState(
                worker,
                live,
                state,
                queue.items.some((item) => item.conversationId === conversationId) ||
                  inboxHasPendingInput(inbox),
              );
              const result = await workerResultInTx(tx, worker);
              const link = workerReplyLink(worker);
              const summary = await workerTextInTx(tx, worker);
              const replyText = result.text;
              const text = [
                summary,
                `Link: ${link ?? "none"}`,
                replyText !== undefined ? `Latest reply:\n${replyText}` : "Latest reply: (none)",
              ].join("\n");
              return toolResult(text, {
                workerId: worker.id,
                ticketId: ticket.id,
                activity,
                summary,
                ...(replyText !== undefined ? { reply: replyText } : {}),
              });
            }, context);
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
                "Use worker send to ask the Worker to stop unnecessary tasks, wait for important tasks to finish, or explain why they must keep running. After it replies, retry worker close. To cancel all tasks without completion notices and close immediately, call worker close with stopTasks: true.",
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
    }),
    { promptSnippet: "Start, inspect, trace, guide, or close a Worker on a Ticket" },
  );
}
