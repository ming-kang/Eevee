import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { TaskTransitionHook } from "@eevee/agent";
import { clipText, FAILED_TASK_STATUSES, TASK_COMMAND_CHARS } from "@eevee/protocol";
import { TicketsDoc } from "./docs.ts";
import { appendEvents, type EventDraft } from "./events.ts";
import { findWorker } from "./ticket-workers.ts";

export const recordTaskTransition: TaskTransitionHook = async (tx, transition) => {
  const { tickets } = await tx.doc(TicketsDoc);
  const found = findWorker(tickets, transition.conversationId);
  const ticket = found?.ticket;
  const worker = found?.worker;
  if (found === undefined && transition.conversationId !== ROOT_CONVERSATION_ID) return;
  const owner = found === undefined ? "router" : "ticket";
  const run = worker?.activeTaskRuns?.[transition.taskId] ?? worker?.n;
  const envelope = {
    conversationId: transition.conversationId,
    ...(ticket === undefined ? {} : { ticketId: ticket.id }),
    ...(run === undefined ? {} : { run }),
  };
  let draft: EventDraft;
  if (transition.kind === "started") {
    if (ticket !== undefined) {
      ticket.activeTasks = (ticket.activeTasks ?? 0) + 1;
      if (worker !== undefined && run !== undefined) {
        worker.activeTaskRuns = { ...worker.activeTaskRuns, [transition.taskId]: run };
      }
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
    if (ticket !== undefined) {
      ticket.activeTasks = Math.max(0, (ticket.activeTasks ?? 0) - 1);
      delete worker?.activeTaskRuns?.[transition.taskId];
      if (FAILED_TASK_STATUSES.has(transition.status)) {
        ticket.failedTasks = (ticket.failedTasks ?? 0) + 1;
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
  await appendEvents(tx, [draft]);
};
