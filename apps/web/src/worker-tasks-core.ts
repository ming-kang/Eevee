import {
  type BackgroundTaskRecord,
  type EeveeEvent,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
} from "@eevee/protocol";

export const TASK_TAIL_LIMIT = 32 * 1024;

export function isActiveTask(task: Pick<BackgroundTaskRecord, "status">): boolean {
  return isActiveTaskStatus(task.status);
}

export function taskElapsed(task: BackgroundTaskRecord, now: number): string {
  const seconds = Math.max(0, Math.floor(((task.endedAt ?? now) - task.startedAt) / 1000));
  const units = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  return units
    .slice(seconds < 3600 ? 1 : 0)
    .map((unit) => String(unit).padStart(2, "0"))
    .join(":");
}

export function appendTaskOutput(previous: string, chunk: string): string {
  return (previous + chunk).slice(-TASK_TAIL_LIMIT);
}

export function isFailedTask(task: { readonly status: string }): boolean {
  return FAILED_TASK_STATUSES.has(task.status);
}

export function orderTasks(tasks: readonly BackgroundTaskRecord[]): BackgroundTaskRecord[] {
  const rank = (task: BackgroundTaskRecord) =>
    isFailedTask(task) ? 0 : isActiveTask(task) ? 1 : 2;
  return [...tasks].sort((a, b) => rank(a) - rank(b) || b.startedAt - a.startedAt);
}

export function replaceTaskList(
  previous: readonly BackgroundTaskRecord[],
  next: readonly BackgroundTaskRecord[],
): BackgroundTaskRecord[] {
  const current = new Map(previous.map((task) => [task.id, task]));
  return next.map((task) => {
    const existing = current.get(task.id);
    return existing && !isActiveTask(existing) && isActiveTask(task) ? existing : task;
  });
}

export function mergeTaskList(
  previous: readonly BackgroundTaskRecord[],
  next: readonly BackgroundTaskRecord[],
): BackgroundTaskRecord[] {
  const merged = replaceTaskList(previous, next);
  const known = new Set(next.map((task) => task.id));
  for (const task of previous) if (!known.has(task.id)) merged.push(task);
  return merged;
}

export function updateTaskList(
  tasks: readonly BackgroundTaskRecord[],
  next: BackgroundTaskRecord,
): readonly BackgroundTaskRecord[] {
  const index = tasks.findIndex((task) => task.id === next.id);
  const current = tasks[index];
  if (!current || (!isActiveTask(current) && isActiveTask(next))) return tasks;
  return tasks.with(index, next);
}

export function applyTaskEvent(
  tasks: readonly BackgroundTaskRecord[],
  event: EeveeEvent,
): readonly BackgroundTaskRecord[] {
  if (event.type === "task.started") {
    const id = event.data.taskId;
    if (tasks.some((task) => task.id === id)) return tasks;
    return [...tasks, { id, command: event.data.command, status: "running", startedAt: event.at }];
  }
  if (event.type !== "task.ended") return tasks;
  const id = event.data.taskId;
  const current = tasks.find((task) => task.id === id);
  if (current === undefined) {
    return [
      ...tasks,
      {
        id,
        command: id,
        status: event.data.status,
        startedAt: event.at - event.data.durationMs,
        endedAt: event.at,
        ...(event.data.exitCode === undefined ? {} : { exitCode: event.data.exitCode }),
      },
    ];
  }
  const next: BackgroundTaskRecord = {
    ...current,
    status: event.data.status,
    endedAt: event.at,
  };
  if (event.data.exitCode === undefined) delete next.exitCode;
  else next.exitCode = event.data.exitCode;
  return tasks.map((task) => (task.id === id ? next : task));
}

export const TASK_LAST_LINE_BYTES = 2048;
const TASK_LAST_LINE_LIMIT = 200;

export function lastOutputLine(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]?.trim();
    if (line)
      return line.length > TASK_LAST_LINE_LIMIT ? `…${line.slice(-TASK_LAST_LINE_LIMIT)}` : line;
  }
  return "";
}
