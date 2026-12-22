import {
  type BackgroundTaskRecord,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
  type StreamEndEvent,
  type TaskNotification,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";

export const TASK_TAIL_LIMIT = 32 * 1024;

export const TASK_STATUS_LABELS: Readonly<Record<BackgroundTaskRecord["status"], LocaleKey>> = {
  queued: "Queued",
  running: "Running",
  stopping: "Stopping",
  completed: "Completed",
  failed: "Failed",
  timed_out: "Timed out",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

export const TASK_OUTCOMES: Readonly<Record<TaskNotification["status"], LocaleKey>> = {
  completed: "Background task finished",
  failed: "Background task failed",
  timed_out: "Background task timed out",
  cancelled: "You stopped this background task",
  interrupted: "Background task interrupted",
};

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

export type OutputPart = { readonly text: string; readonly href?: string };

export function splitOutputLinks(output: string): OutputPart[] {
  const parts: OutputPart[] = [];
  let end = 0;
  for (const { 0: found, index } of output.matchAll(/https?:\/\/[^\s"'`<>]+/g)) {
    const text = found.replace(/[).,;:!?\]}]+$/, "");
    if (!URL.canParse(text)) continue;
    if (index > end) parts.push({ text: output.slice(end, index) });
    parts.push({ text, href: text.replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])/, "$1localhost") });
    end = index + text.length;
  }
  if (end < output.length) parts.push({ text: output.slice(end) });
  return parts;
}

export function isOutputFinished({ reason }: Pick<StreamEndEvent, "reason">): boolean {
  return reason !== "closed";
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

export function updateTaskList(
  tasks: readonly BackgroundTaskRecord[],
  next: BackgroundTaskRecord,
): readonly BackgroundTaskRecord[] {
  const index = tasks.findIndex((task) => task.id === next.id);
  const current = tasks[index];
  if (!current || (!isActiveTask(current) && isActiveTask(next))) return tasks;
  return tasks.with(index, next);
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
