import type { BackgroundTaskRecord } from "@eevee/protocol";
import { isActiveTask, isFailedTask, partitionTasks } from "./worker-tasks-core.ts";

export { splitTaskCommand } from "./worker-tasks-core.ts";

export type TaskFilterMode = "all" | "active" | "failed";

export const TASK_RECENT_LIMIT = 5;
export const TASK_PREVIEW_LINES = 6;
export const TASK_EXPANDED_LINES = 160;
export const POPOVER_RECENT_LIMIT = 3;
export const POPOVER_ACTIVE_LIMIT = 4;

export type TaskQuickMenuModel =
  | { readonly kind: "loading" }
  | { readonly kind: "empty" }
  | {
      readonly kind: "ready";
      readonly active: BackgroundTaskRecord[];
      readonly recent: BackgroundTaskRecord[];
    };

export function taskQuickMenuModel(
  tasks: readonly BackgroundTaskRecord[],
  loaded: boolean,
): TaskQuickMenuModel {
  if (!loaded && tasks.length === 0) return { kind: "loading" };
  const { active, past } = partitionTasks(tasks);
  if (active.length === 0 && past.length === 0) return { kind: "empty" };
  return {
    kind: "ready",
    active: active.slice(0, POPOVER_ACTIVE_LIMIT),
    recent: past.slice(0, POPOVER_RECENT_LIMIT),
  };
}

export function matchesTaskQuery(task: BackgroundTaskRecord, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const command = task.command.toLowerCase();
  const id = task.id.toLowerCase();
  return terms.every((term) => command.includes(term) || id.includes(term));
}

export function filterTasksByMode(
  tasks: readonly BackgroundTaskRecord[],
  mode: TaskFilterMode,
  query: string,
): BackgroundTaskRecord[] {
  return tasks.filter((task) => {
    if (mode === "active" && !isActiveTask(task)) return false;
    if (mode === "failed" && !isFailedTask(task)) return false;
    return matchesTaskQuery(task, query);
  });
}

export type TaskOutputSlicePreview = {
  readonly text: string;
  readonly hiddenCount: number;
  readonly totalLines: number;
  readonly collapsible: boolean;
};

export function previewTaskOutput(
  text: string,
  expanded: boolean,
  previewLines = TASK_PREVIEW_LINES,
  maxExpandedLines = TASK_EXPANDED_LINES,
): TaskOutputSlicePreview {
  if (!text) return { text: "", hiddenCount: 0, totalLines: 0, collapsible: false };
  const lines = text.split("\n");
  const limit = expanded ? maxExpandedLines : previewLines;
  const shown = lines.slice(-limit).join("\n");
  const hiddenCount = Math.max(0, lines.length - limit);
  return {
    text: shown,
    hiddenCount,
    totalLines: lines.length,
    collapsible: expanded && lines.length > previewLines,
  };
}

export function formatTaskStart(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(ms);
}

export type TailOutputBuffer = {
  readonly text: string;
  readonly cut: boolean;
  readonly endByte: number;
};

export function appendTailChunk(
  previous: TailOutputBuffer,
  chunk: { readonly text: string; readonly fromByte: number; readonly endByte: number },
  limit: number,
): TailOutputBuffer {
  const combined = previous.text + chunk.text;
  const text = combined.slice(-limit);
  return {
    text,
    cut: previous.cut || chunk.fromByte > previous.endByte || text.length < combined.length,
    endByte: Math.max(previous.endByte, chunk.endByte),
  };
}
