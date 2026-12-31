import {
  BackgroundTaskId,
  type BackgroundTaskRecord,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
} from "@eevee/protocol";

export const reasons = ["completed", "failed", "cancelled", "timed_out", "interrupted"] as const;
export type TaskFilter = "all" | (typeof reasons)[number];

function compactPath(word: string) {
  const path = word.replace(/^(["'])(.*)\1$/s, "$2");
  if (path.includes("://") || /[=<>|;]/.test(path)) return word;
  const parts = path.split(/[\\/]/);
  const file = parts.at(-1);
  return parts.length > 2 && file ? `…/${file}` : word;
}

function cleanCommandLabel(command: string) {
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
  return parts.join(" ").replace(/\s+/g, " ");
}

export function commandDisplayLabel(command: string) {
  const label = cleanCommandLabel(command);
  const chars = Array.from(label);
  if (chars.length <= 72) return label;
  return `${chars.slice(0, 45).join("")}…${chars.slice(-26).join("")}`;
}

function charUnits(ch: string) {
  return (ch.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1;
}

function labelUnits(text: string) {
  return Array.from(text).reduce((n, ch) => n + charUnits(ch), 0);
}

export function commandLabelParts(command: string): { start: string; end: string } {
  const label = cleanCommandLabel(command);
  if (labelUnits(label) <= 28) return { start: label, end: "" };
  const chars = Array.from(label);
  let end = "";
  let units = 0;
  for (const ch of [...chars].reverse()) {
    const u = charUnits(ch);
    if (units + u > 11) break;
    end = ch + end;
    units += u;
  }
  const tailLength = Array.from(end).length;
  return { start: chars.slice(0, Math.max(1, chars.length - tailLength)).join(""), end };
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

export function filterTasks<T extends BackgroundTaskRecord>(
  tasks: readonly T[],
  filter: TaskFilter,
  query: string,
) {
  const term = query.trim().toLowerCase();
  const lookup = taskLookupId(term);
  return tasks.filter((task) => {
    if (filter !== "all" && task.status !== filter) return false;
    if (lookup === term) return task.id === lookup;
    return !term || task.command.toLowerCase().includes(term) || task.id === lookup;
  });
}

export const PAGE_SIZE = 25;

export function taskWindow<T>(tasks: readonly T[], limit: number) {
  return { rows: tasks.slice(0, limit), hasMore: tasks.length > limit };
}

export function taskLookupId(query: string) {
  const term = query.trim().toLowerCase();
  const id = term.startsWith("task-") ? term : `task-${term}`;
  return BackgroundTaskId.is(id) ? id : undefined;
}

export function logStartByte({ endByte, text }: { endByte: number; text: string }) {
  return Math.max(0, endByte - new TextEncoder().encode(text).byteLength);
}
