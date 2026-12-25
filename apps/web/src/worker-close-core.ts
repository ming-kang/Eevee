import type { CloseWorkerResponse, Ticket, WorkerActiveTask } from "@eevee/protocol";

export type CloseDialogState =
  | { readonly step: "idle" }
  | { readonly step: "confirm_close" }
  | { readonly step: "confirm_stop_tasks"; readonly tasks: readonly WorkerActiveTask[] };

export type CloseWorkerCall = (options?: {
  readonly stopTasks?: boolean;
}) => Promise<CloseWorkerResponse>;

export function startCloseConfirmation(): CloseDialogState {
  return { step: "confirm_close" };
}

export function closeDialogAfterResult(result: CloseWorkerResponse): CloseDialogState {
  return result.closed ? { step: "idle" } : { step: "confirm_stop_tasks", tasks: result.tasks };
}

export async function closeWorkerAttempt(
  close: CloseWorkerCall,
  stopTasks = false,
): Promise<{ closed: boolean; dialog: CloseDialogState }> {
  const result = await close(stopTasks ? { stopTasks: true } : undefined);
  return { closed: result.closed, dialog: closeDialogAfterResult(result) };
}

export function openWorkersOf(ticket: Pick<Ticket, "workers">) {
  return ticket.workers.filter((worker) => worker.closedAt === undefined);
}
