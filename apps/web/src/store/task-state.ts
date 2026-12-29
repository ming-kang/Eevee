import {
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  isActiveTaskStatus,
  isTerminalTaskStatus,
} from "@eevee/protocol";

function phase(status: BackgroundTaskStatus) {
  switch (status) {
    case "queued":
      return 0;
    case "running":
      return 1;
    case "stopping":
      return 2;
    default:
      return 3;
  }
}

export function mergeTaskRecords(
  previous: BackgroundTaskRecord | undefined,
  next: BackgroundTaskRecord,
): BackgroundTaskRecord {
  if (!previous || previous.id !== next.id) return next;
  if (
    previous.status !== next.status &&
    (isTerminalTaskStatus(previous.status) || phase(next.status) < phase(previous.status))
  )
    return previous;
  if (
    previous.status === next.status &&
    ((next.endedAt ?? 0) < (previous.endedAt ?? 0) ||
      (next.lastOutputAt ?? 0) < (previous.lastOutputAt ?? 0))
  )
    return previous;
  return { ...previous, ...next };
}

export function partitionTasks(
  previous: readonly BackgroundTaskRecord[],
  next: readonly BackgroundTaskRecord[],
) {
  const known = new Map(previous.map((task) => [task.id, task]));
  const records = new Map<BackgroundTaskRecord["id"], BackgroundTaskRecord>();
  for (const task of next) {
    records.set(task.id, mergeTaskRecords(records.get(task.id) ?? known.get(task.id), task));
  }
  const tasks = Array.from(records.values());
  const activeTasks = tasks.filter((task) => isActiveTaskStatus(task.status));
  const finishedTasks = tasks
    .filter((task) => isTerminalTaskStatus(task.status))
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
  return { tasks, activeTasks, finishedTasks };
}
