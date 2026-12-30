import { hasCollaboration } from "./collaboration-model.ts";
import { atPageBoundary } from "./locations.ts";
import { hasThoughts } from "./thoughts-model.ts";
import type { ChatRow, FailureRow, ProcessRow, TaskStep } from "./timeline.ts";
import { taskLineState, visibleWorkSteps } from "./work-model.ts";

export type Execution = {
  turnKey?: string;
  rows: (ProcessRow | FailureRow)[];
  partial: boolean;
};

function executionFor(rows: readonly ChatRow[], start: number, end: number) {
  let message: ChatRow | undefined;
  const execution: Execution = { rows: [], partial: false };
  const tasks = new Map<string, TaskStep>();
  for (let i = start; i < end; i++) {
    const row = rows[i];
    if (row?.kind === "process" && row.category !== "decision") {
      for (const step of row.steps) {
        if (step.kind !== "task") continue;
        const status = taskLineState(step.task);
        if (status === "failed" || status === "warning") tasks.set(step.task.taskId, step);
        else tasks.delete(step.task.taskId);
      }
      if (!visibleWorkSteps(row.steps).some((step) => step.kind !== "thinking")) continue;
      execution.rows.push(row);
      execution.partial ||= atPageBoundary(rows, i);
    } else if (row?.kind === "failure" && row.state === "past") {
      execution.rows.push(row);
    } else if ((row?.kind === "assistant" && row.text && row.entryId) || row?.kind === "user") {
      message = row;
    }
  }
  const first = rows[start];
  if (first?.kind === "user") execution.turnKey = first.key;
  return { message, execution, tasks };
}

export function currentExecution(dialogue: ReturnType<typeof routerDialogue>, opened: Execution) {
  for (const record of [...dialogue.actions.values(), dialogue.detached]) {
    if (opened.turnKey) {
      if (record.turnKey === opened.turnKey) return record;
    } else if (record.rows.some((row) => row.key === opened.rows[0]?.key)) return record;
  }
}

export function routerDialogue(rows: readonly ChatRow[], focus?: ChatRow) {
  const visible: ChatRow[] = [];
  const actions = new Map<string, Execution>();
  const alerts = new Map<string, TaskStep[]>();
  const detached: Execution = { rows: [], partial: false };
  let date: ChatRow | undefined;

  function turn(start: number, end: number) {
    const { message, execution, tasks } = executionFor(rows, start, end);
    if (execution.rows.length) {
      if (message) actions.set(message.key, execution);
      else {
        detached.rows.push(...execution.rows);
        detached.partial ||= execution.partial;
      }
    }
    for (let i = start; i < end; i++) {
      const row = rows[i];
      if (!row) continue;
      if (row.kind === "date") {
        date = row;
        continue;
      }
      if (row.kind === "notice" && (row.internal || row.redundantAnswered) && row !== focus)
        continue;
      if (row.kind === "process" && row.category !== "decision") {
        const blocked = row.steps.filter(
          (step): step is TaskStep => step.kind === "task" && tasks.get(step.task.taskId) === step,
        );
        if (blocked.length) alerts.set(row.key, blocked);
        if (
          row !== focus &&
          !blocked.length &&
          !hasCollaboration(row.steps) &&
          !hasThoughts(row.steps)
        )
          continue;
      }
      if (row.kind === "failure" && row.state === "past" && row !== focus) continue;
      const previous = visible.at(-1);
      if (
        row.kind === "notice" &&
        row.hasAskCard &&
        row !== focus &&
        previous?.kind === "process" &&
        previous.category === "decision" &&
        previous.steps.some(
          (step) =>
            step.kind === "tool" &&
            step.resultId !== undefined &&
            step.resultId === row.askResultId,
        )
      )
        continue;
      if (date && row.kind !== "gap" && row.kind !== "earlier") {
        visible.push(date);
        date = undefined;
      }
      visible.push(row);
    }
  }

  let start = 0;
  for (const [index, row] of rows.entries()) {
    if (row.kind === "user" || row.kind === "gap" || row.kind === "earlier") {
      turn(start, index);
      start = index;
    }
  }
  turn(start, rows.length);
  return { rows: visible, actions, alerts, detached };
}
