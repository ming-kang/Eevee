import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type TaskStream, type TaskStreamCallbacks, taskStatusPhase } from "@eevee/agent";
import type { WorkerId as CoreWorkerId, OutputReadOptions, ProjectHandle } from "@eevee/core";

export { taskStatusPhase };
export type WorkerTaskStreamCallbacks = TaskStreamCallbacks;
export type WorkerTaskStream = TaskStream;

export function subscribeWorkerTaskStream(
  handle: ProjectHandle,
  workerId: CoreWorkerId,
  taskId: string,
  options?: OutputReadOptions,
): Promise<WorkerTaskStream> {
  return handle.subscribeWorkerTaskStream(workerId, taskId, options, BACKGROUND_CONTEXT);
}
