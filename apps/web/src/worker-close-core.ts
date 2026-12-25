import type { CloseWorkerResponse, WorkerActiveTask } from "@eevee/protocol";

export type CloseDialogState =
  | { readonly step: "idle" }
  | { readonly step: "confirm_close" }
  | { readonly step: "confirm_stop_tasks"; readonly tasks: readonly WorkerActiveTask[] };

export function startCloseConfirmation(): CloseDialogState {
  return { step: "confirm_close" };
}

export function closeDialogAfterResult(result: CloseWorkerResponse): CloseDialogState {
  return result.closed ? { step: "idle" } : { step: "confirm_stop_tasks", tasks: result.tasks };
}
