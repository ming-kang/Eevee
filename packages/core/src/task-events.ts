import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { TaskTransitionHook } from "@eevee/agent";
import { clipText, FAILED_TASK_STATUSES, TASK_COMMAND_CHARS, WorkerId } from "@eevee/protocol";
import { appendEvents, type EventDraft } from "./events.ts";
import { trackTicketTasks, workerInTx } from "./ticket-store.ts";

export const recordTaskTransition: TaskTransitionHook = async (tx, transition) => {
  const { conversationId, taskId, at } = transition;
  const router = conversationId === ROOT_CONVERSATION_ID;
  const target = router ? undefined : await workerInTx(tx, WorkerId.from(conversationId));
  if (!router && !target) return;
  if (target) {
    const { ticket, worker } = target;
    const previous = ticket.activeTasks;
    if (transition.kind === "started") {
      ticket.activeTasks++;
      worker.activeTasks++;
    } else {
      ticket.activeTasks = Math.max(0, ticket.activeTasks - 1);
      worker.activeTasks = Math.max(0, worker.activeTasks - 1);
      if (FAILED_TASK_STATUSES.has(transition.status)) ticket.failedTasks++;
    }
    await trackTicketTasks(tx, ticket, previous);
  }

  const owner = router ? "router" : "ticket";
  const event: EventDraft =
    transition.kind === "started"
      ? {
          type: "task.started",
          data: { taskId, owner, command: clipText(transition.command, TASK_COMMAND_CHARS) },
        }
      : {
          type: "task.ended",
          data: {
            taskId,
            owner,
            status: transition.status,
            ...(transition.exitCode !== undefined && { exitCode: transition.exitCode }),
            durationMs: transition.durationMs,
          },
        };
  await appendEvents(tx, [{ ...event, ticketId: target?.ticket.id, worker: target?.worker }], at);
};
