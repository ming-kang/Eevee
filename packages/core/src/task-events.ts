import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { TaskTransitionHook } from "@eevee/agent";
import { clipText, FAILED_TASK_STATUSES, TASK_COMMAND_CHARS } from "@eevee/protocol";
import { TicketsDoc } from "./docs.ts";
import { appendEvents, type EventDraft } from "./events.ts";

export const recordTaskTransition: TaskTransitionHook = async (tx, transition) => {
  const { tickets } = await tx.doc(TicketsDoc);
  const ticket = tickets.find((item) => item.run?.conversationId === transition.conversationId);
  if (ticket === undefined && transition.conversationId !== ROOT_CONVERSATION_ID) return;
  const owner = ticket === undefined ? "router" : "ticket";
  const run = ticket?.activeTaskRuns?.[transition.taskId] ?? ticket?.run?.n;
  const envelope =
    ticket === undefined ? {} : { ticketId: ticket.id, ...(run === undefined ? {} : { run }) };
  let draft: EventDraft;
  if (transition.kind === "started") {
    if (ticket !== undefined) {
      ticket.activeTasks = (ticket.activeTasks ?? 0) + 1;
      if (run !== undefined) {
        ticket.activeTaskRuns = { ...ticket.activeTaskRuns, [transition.taskId]: run };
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
      delete ticket.activeTaskRuns?.[transition.taskId];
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
