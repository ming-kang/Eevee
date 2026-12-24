import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { TaskTransitionHook } from "@eevee/agent";
import { clipText, EVENT_TEXT_CHARS, FAILED_TASK_STATUSES, WorkerId } from "@eevee/protocol";
import { appendEvents, type EventDraft } from "./events.ts";
import { enqueueTicketUpdateInTx } from "./router-outbox.ts";
import { trackTicketTasks, workerInTx } from "./ticket-store.ts";

export const recordTaskTransition: TaskTransitionHook = async (tx, transition) => {
  const { conversationId, taskId, at } = transition;
  if (conversationId === ROOT_CONVERSATION_ID) return;
  const target = await workerInTx(tx, WorkerId.from(conversationId));
  if (!target) return;
  const { ticket, worker } = target;
  const previous = ticket.activeTasks;
  let event: EventDraft;
  if (transition.kind === "started") {
    ticket.activeTasks++;
    worker.activeTasks++;
    const command = clipText(transition.command, EVENT_TEXT_CHARS);
    event = { type: "task.started", worker, data: { taskId, command } };
  } else {
    const { status, exitCode } = transition;
    ticket.activeTasks = Math.max(0, ticket.activeTasks - 1);
    worker.activeTasks = Math.max(0, worker.activeTasks - 1);
    if (FAILED_TASK_STATUSES.has(status)) ticket.failedTasks++;
    event = {
      type: "task.ended",
      worker,
      data: { taskId, status, ...(exitCode !== undefined && { exitCode }) },
    };
  }
  await trackTicketTasks(tx, ticket, previous);
  await appendEvents(tx, ticket.id, [event], at);
  if (
    transition.kind === "ended" &&
    transition.detached &&
    transition.status !== "cancelled" &&
    worker.closedAt === undefined
  ) {
    const { status, exitCode } = transition;
    const result = exitCode === undefined ? status : `${status}, exit code ${exitCode}`;
    const body = `Background task ${taskId} from Worker ${worker.id} on ${ticket.id} ended after its reply (${result}). If the result matters, use worker send to have the Worker check it.`;
    await enqueueTicketUpdateInTx(tx, ticket.id, body, at);
  }
};
