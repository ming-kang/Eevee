import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { TaskTransitionHook } from "@eevee/agent";
import { clipText, FAILED_TASK_STATUSES, TASK_COMMAND_CHARS, WorkerId } from "@eevee/protocol";
import { appendEvents, type EventDraft } from "./events.ts";
import { trackTicketTasks, workerInTx } from "./ticket-store.ts";

export const recordTaskTransition: TaskTransitionHook = async (tx, transition) => {
  const found =
    transition.conversationId === ROOT_CONVERSATION_ID
      ? undefined
      : await workerInTx(tx, WorkerId.from(transition.conversationId));
  const ticket = found?.ticket;
  const worker = found?.worker;
  if (found === undefined && transition.conversationId !== ROOT_CONVERSATION_ID) return;
  const owner = found === undefined ? "router" : "ticket";
  const envelope = {
    ...(ticket === undefined ? {} : { ticketId: ticket.id }),
    ...(worker === undefined ? {} : { workerId: worker.id, dispatchNo: worker.dispatchNo }),
  };
  const previous = ticket?.activeTasks ?? 0;
  let draft: EventDraft;
  if (transition.kind === "started") {
    if (ticket && worker) {
      ticket.activeTasks++;
      worker.activeTasks++;
    }
    draft = {
      type: "task.started",
      ...envelope,
      at: transition.at,
      data: {
        taskId: transition.taskId,
        owner,
        command: clipText(transition.command, TASK_COMMAND_CHARS),
      },
    };
  } else {
    if (ticket && worker) {
      ticket.activeTasks = Math.max(0, ticket.activeTasks - 1);
      worker.activeTasks = Math.max(0, worker.activeTasks - 1);
      if (FAILED_TASK_STATUSES.has(transition.status)) {
        ticket.failedTasks++;
      }
    }
    draft = {
      type: "task.ended",
      ...envelope,
      at: transition.at,
      data: {
        taskId: transition.taskId,
        owner,
        status: transition.status,
        ...(transition.exitCode === undefined ? {} : { exitCode: transition.exitCode }),
        durationMs: transition.durationMs,
      },
    };
  }
  if (ticket) await trackTicketTasks(tx, ticket, previous);
  await appendEvents(tx, [draft]);
};
