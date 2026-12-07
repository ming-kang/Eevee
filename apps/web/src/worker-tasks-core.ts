import type { BackgroundTaskRecord } from "@eevee/protocol";

export const TASK_TAIL_LIMIT = 32 * 1024;

export function isActiveTask(task: BackgroundTaskRecord): boolean {
  return task.status === "queued" || task.status === "running" || task.status === "stopping";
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
