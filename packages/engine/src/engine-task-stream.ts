import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type TaskStream, type TaskStreamCallbacks, taskStatusPhase } from "@eevee/agent";
import type { OutputReadOptions, ProjectHandle, TaskOwner } from "@eevee/core";

export type { TaskOwner };
export { taskStatusPhase };
export type OwnedTaskStreamCallbacks = TaskStreamCallbacks;
export type OwnedTaskStream = TaskStream;

export function subscribeTaskStream(
  handle: ProjectHandle,
  owner: TaskOwner,
  taskId: string,
  options?: OutputReadOptions,
): Promise<OwnedTaskStream> {
  return handle.backgroundTasks.subscribeStream(owner, taskId, options, BACKGROUND_CONTEXT);
}
