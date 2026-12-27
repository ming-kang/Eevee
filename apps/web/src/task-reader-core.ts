import type { BackgroundTaskRecord } from "@eevee/protocol";
import { isActiveTask, isFailedTask, partitionTasks } from "./worker-tasks-core.ts";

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
