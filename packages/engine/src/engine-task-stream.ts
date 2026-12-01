import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type TaskStream, type TaskStreamCallbacks, taskStatusPhase } from "@eevee/agent";
import type { OutputReadOptions, ProjectHandle } from "@eevee/core";

export { taskStatusPhase };
export type TicketTaskStreamCallbacks = TaskStreamCallbacks;
export type TicketTaskStream = TaskStream;

export function subscribeTicketTaskStream(
  handle: ProjectHandle,
  ticketId: string,
  taskId: string,
  options?: OutputReadOptions,
): Promise<TicketTaskStream> {
  return handle.tickets.subscribeTaskStream(ticketId, taskId, options, BACKGROUND_CONTEXT);
}
