import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
} from "@eevee/protocol";
import type { Locale } from "../../i18n.ts";
import { labels } from "./labels.ts";

export type TaskFilter = "all" | "active" | "failed";

function compactPath(word: string) {
  const path = word.replace(/^(["'])(.*)\1$/s, "$2");
  if (path.includes("://") || /[=<>|;]/.test(path)) return word;
  const parts = path.split(/[\\/]/);
  const file = parts.at(-1);
  return parts.length > 2 && file ? `…/${file}` : word;
}

export function commandDisplayLabel(command: string) {
  const redirected = /^([^;\n<>]*\S) +> *([^;\s]+\.log) +2>&1;/.exec(command);
  const summary = redirected ? `${redirected[1]} > ${redirected[2]}` : command;
  const words = summary.match(/(?:"[^"]*"|'[^']*'|[^"'\s]+|["'])+/g) ?? [];
  const assignment = /^[A-Za-z_]\w*=/;
  let start = words[0] === "env" && assignment.test(words[1] ?? "") ? 1 : 0;
  while (start < words.length - 1 && assignment.test(words[start] ?? "")) start++;
  const parts = words.slice(start).map(compactPath);
  const script = parts[1];
  if (
    script &&
    /^(?:…\/)?(?:node|python[\d.]*)(?:\.exe)?$/i.test(parts[0] ?? "") &&
    /\.(?:[cm]?[jt]s|py)$/i.test(script)
  ) {
    parts.splice(0, 2, script.replace(/^…\//, ""));
  }
  const label = parts.join(" ").replace(/\s+/g, " ");
  const chars = Array.from(label);
  if (chars.length <= 72) return label;
  return `${chars.slice(0, 45).join("")}…${chars.slice(-26).join("")}`;
}

export function clockDuration(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  return `${hours ? `${two(hours)}:` : ""}${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}

export function taskResultMeta(task: BackgroundTaskRecord, now?: number) {
  const end = task.endedAt ?? (isActiveTaskStatus(task.status) ? now : undefined);
  const duration =
    end !== undefined && end >= task.startedAt ? clockDuration(end - task.startedAt) : undefined;
  if (task.status === "completed") {
    return { kind: duration ? "duration" : "none", duration } as const;
  }
  if (FAILED_TASK_STATUSES.has(task.status)) {
    return task.exitCode !== undefined
      ? ({ kind: "exitCode", exitCode: task.exitCode, duration } as const)
      : ({ kind: "failedLabel", duration } as const);
  }
  return { kind: "statusLabel", duration } as const;
}

export function filterTasks(
  tasks: readonly BackgroundTaskRecord[],
  filter: TaskFilter,
  query: string,
) {
  const term = query.trim().toLowerCase();
  return tasks.filter((task) => {
    if (filter === "active" && !isActiveTaskStatus(task.status)) return false;
    if (filter === "failed" && !FAILED_TASK_STATUSES.has(task.status)) return false;
    return !term || task.id.includes(term) || task.command.toLowerCase().includes(term);
  });
}

export const PAGE_SIZE = 25;

export function taskWindow(
  tasks: readonly BackgroundTaskRecord[],
  limit: number,
  selected?: BackgroundTaskId,
) {
  const position = selected ? tasks.findIndex((task) => task.id === selected) + 1 : 0;
  const end = Math.max(limit, Math.ceil(position / PAGE_SIZE) * PAGE_SIZE);
  return { rows: tasks.slice(0, end), hasMore: tasks.length > end };
}

export function taskLookupId(query: string) {
  const term = query.trim().toLowerCase();
  const id = term.startsWith("task-") ? term : `task-${term}`;
  return BackgroundTaskId.is(id) ? id : undefined;
}

export function groupHeaderLabel(filter: TaskFilter, locale: Locale = "zh-CN") {
  return labels[locale][filter === "all" ? "recent" : filter];
}

export function popoverTasks(
  activeTasks: readonly BackgroundTaskRecord[],
  finishedTasks: readonly BackgroundTaskRecord[],
) {
  const active = activeTasks.slice(0, 3);
  return {
    active,
    recent: finishedTasks.slice(0, 3 - active.length),
    hiddenActive: activeTasks.length - active.length,
  };
}

export function logStartByte({ endByte, text }: { endByte: number; text: string }) {
  return Math.max(0, endByte - new TextEncoder().encode(text).byteLength);
}
