import {
  type BackgroundTaskRecord,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
  type StreamEndEvent,
  type TaskNotification,
} from "@eevee/protocol";
import { type Locale, type LocaleKey, type Translate, translate } from "./i18n-core.ts";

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

const TASK_OUTCOMES: Readonly<Record<TaskNotification["status"], LocaleKey>> = {
  completed: "Background task finished",
  failed: "Background task failed",
  timed_out: "Background task timed out",
  cancelled: "Background task cancelled",
  interrupted: "Background task interrupted",
};

export function taskOutcome({ status, exitCode }: TaskNotification, locale: Locale) {
  if (status === "failed" && exitCode !== undefined)
    return translate(locale, "Exit code {code}", { code: exitCode });
  return translate(locale, TASK_OUTCOMES[status]);
}

export function isActiveTask(task: Pick<BackgroundTaskRecord, "status">): boolean {
  return isActiveTaskStatus(task.status);
}

export function activeTaskCount(tasks: readonly BackgroundTaskRecord[]): number {
  return tasks.filter(isActiveTask).length;
}

export function taskElapsed(task: BackgroundTaskRecord, now: number): string {
  const seconds = Math.max(0, Math.floor(((task.endedAt ?? now) - task.startedAt) / 1000));
  const units = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  return units
    .slice(seconds < 3600 ? 1 : 0)
    .map((unit) => String(unit).padStart(2, "0"))
    .join(":");
}

export function taskRowResult(task: BackgroundTaskRecord, now: number, t: Translate) {
  const active = isActiveTask(task);
  const failed = isFailedTask(task);
  const elapsed =
    active || (task.endedAt !== undefined && task.endedAt >= task.startedAt)
      ? taskElapsed(task, now)
      : undefined;
  const exit =
    !active && task.exitCode !== undefined
      ? t("Exit code {code}", { code: task.exitCode })
      : undefined;
  const status = task.status === "completed" ? undefined : t(TASK_STATUS_LABELS[task.status]);
  return {
    label: failed ? (exit ?? status) : status,
    elapsed,
    detailExit: failed ? undefined : exit,
  };
}

export function appendTaskOutput(previous: string, chunk: string, limit: number): string {
  return (previous + chunk).slice(-limit);
}

type OutputPart = { readonly text: string; readonly href?: string };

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

function byTaskId(a: BackgroundTaskRecord, b: BackgroundTaskRecord): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareActiveTasks(a: BackgroundTaskRecord, b: BackgroundTaskRecord): number {
  return b.startedAt - a.startedAt || byTaskId(a, b);
}

function comparePastTasks(a: BackgroundTaskRecord, b: BackgroundTaskRecord): number {
  return (
    (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt) ||
    b.startedAt - a.startedAt ||
    byTaskId(a, b)
  );
}

export function partitionTasks(tasks: readonly BackgroundTaskRecord[]): {
  active: BackgroundTaskRecord[];
  past: BackgroundTaskRecord[];
} {
  const active: BackgroundTaskRecord[] = [];
  const past: BackgroundTaskRecord[] = [];
  for (const task of tasks) (isActiveTask(task) ? active : past).push(task);
  active.sort(compareActiveTasks);
  past.sort(comparePastTasks);
  return { active, past };
}

export function orderTasks(tasks: readonly BackgroundTaskRecord[]): BackgroundTaskRecord[] {
  const { active, past } = partitionTasks(tasks);
  return [...active, ...past];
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

const ASSIGNMENT_NAME = /(\$env:)?[A-Za-z_][A-Za-z0-9_]*=/y;

function skipSpaces(text: string, from: number): number {
  let index = from;
  while (index < text.length && /\s/.test(text[index] ?? "")) index++;
  return index;
}

function skipParens(text: string, openIndex: number): number {
  let depth = 0;
  let index = openIndex;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      index++;
      while (index < text.length && text[index] !== quote) {
        index += text[index] === "\\" ? 2 : 1;
      }
      if (index >= text.length) return -1;
      index++;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return index + 1;
    }
    index++;
  }
  return -1;
}

function assignmentEnd(text: string, index: number): number {
  ASSIGNMENT_NAME.lastIndex = index;
  const match = ASSIGNMENT_NAME.exec(text);
  if (!match) return -1;
  let cursor = index + match[0].length;
  const quote = text[cursor];
  if (quote === '"' || quote === "'") {
    cursor++;
    while (cursor < text.length && text[cursor] !== quote) {
      cursor += quote === '"' && text[cursor] === "\\" ? 2 : 1;
    }
    return cursor < text.length ? cursor + 1 : -1;
  }
  while (cursor < text.length) {
    const char = text[cursor];
    if (char === "$" && text[cursor + 1] === "(") {
      const end = skipParens(text, cursor + 1);
      if (end === -1) return -1;
      cursor = end;
      continue;
    }
    if (char && /[\s;&|]/.test(char)) break;
    cursor++;
  }
  return cursor;
}

export type TaskCommandDisplay = {
  readonly summary: string;
  readonly prefix?: string;
};

export function splitTaskCommand(command: string): TaskCommandDisplay {
  let cursor = skipSpaces(command, 0);
  let lastAssignEnd = -1;
  let summaryStart = cursor;
  for (let guard = 0; guard < 64; guard++) {
    let assignStart = cursor;
    let tokenEnd = assignmentEnd(command, assignStart);
    if (tokenEnd === -1 && command.startsWith("env", cursor)) {
      const afterEnv = cursor + 3;
      if (afterEnv < command.length && /\s/.test(command[afterEnv] ?? "")) {
        assignStart = skipSpaces(command, afterEnv);
        tokenEnd = assignmentEnd(command, assignStart);
      }
    }
    if (tokenEnd === -1) break;
    lastAssignEnd = tokenEnd;
    cursor = skipSpaces(command, tokenEnd);
    summaryStart = cursor;
    if (command.startsWith("&&", cursor)) {
      cursor = skipSpaces(command, cursor + 2);
      summaryStart = cursor;
      continue;
    }
    if (command[cursor] === ";") {
      cursor = skipSpaces(command, cursor + 1);
      summaryStart = cursor;
      continue;
    }
    if (assignmentEnd(command, cursor) !== -1) continue;
    break;
  }
  if (lastAssignEnd === -1 || summaryStart >= command.length) return { summary: command };
  return {
    summary: command.slice(summaryStart),
    prefix: command.slice(0, lastAssignEnd).trim(),
  };
}

const SCRIPT_RUNNER = /^(?:node|bun|python[\d.]*|bash|sh|pwsh)(?:\.exe)?$/i;

export function taskDisplayLabel(command: string): string {
  const { summary } = splitTaskCommand(command);
  const words = summary.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const runner = SCRIPT_RUNNER.test(words[0] ?? "");
  const parts = words.map((word, index) => {
    if (word.startsWith("-") || word.includes("://")) return word;
    const name = /^(["']?)[^"';|&=<>]*[/\\]([^"'\\/]+)\1$/.exec(word)?.[2];
    if (!name) return word;
    return runner && index === 1 ? name : `…/${name}`;
  });
  const file = parts.findIndex((part, index) => part !== words[index]);
  let label = parts.join(" ");
  if (file > 0 && ((runner && file === 1) || label.length > 64)) {
    label = parts.slice(file).join(" ");
  }
  const chars = Array.from(label);
  return chars.length <= 64 ? label : `${chars.slice(0, 39).join("")}…${chars.slice(-24).join("")}`;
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
