import { hasCollaboration } from "./collaboration-model.ts";
import { atPageBoundary } from "./locations.ts";
import { hasThoughts } from "./thoughts-model.ts";
import type { ChatRow, FailureRow, ProcessRow, Step, TaskStep } from "./timeline.ts";
import { taskLineState, visibleWorkSteps } from "./work-model.ts";

export type Execution = {
  turnKey?: string;
  rows: (ProcessRow | FailureRow)[];
  partial: boolean;
};

function taskAlerts(rows: readonly ChatRow[]) {
  const alerts = new Map<string, TaskStep[]>();
  const seen = new Set<string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.kind === "gap" || row?.kind === "earlier") seen.clear();
    if (row?.kind !== "process" || row.category === "decision") continue;
    const blocked: TaskStep[] = [];
    for (let j = row.steps.length - 1; j >= 0; j--) {
      const step = row.steps[j];
      if (step?.kind !== "task" || step.task.status === "cancelled" || seen.has(step.task.taskId))
        continue;
      seen.add(step.task.taskId);
      if (taskLineState(step.task) !== "done") blocked.push(step);
    }
    if (blocked.length) alerts.set(row.key, blocked.reverse());
  }
  return alerts;
}

function executionFor(rows: readonly ChatRow[], start: number, end: number) {
  let message: ChatRow | undefined;
  const execution: Execution = { rows: [], partial: false };
  for (let i = start; i < end; i++) {
    const row = rows[i];
    if (row?.kind === "process" && row.category !== "decision") {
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
  return { message, execution };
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
  const alerts = taskAlerts(rows);
  const collaborations = new Map<string, Step[]>();
  const detached: Execution = { rows: [], partial: false };
  let date: ChatRow | undefined;

  function turn(start: number, end: number) {
    const { message, execution } = executionFor(rows, start, end);
    let exchanges: Step[] | undefined;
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
      if (row.kind === "notice" && row.internal && row !== focus) continue;
      if (row.kind === "failure" && row.state === "past" && row !== focus) continue;
      if (row.kind === "process" && row.category !== "decision") {
        if (hasCollaboration(row.steps)) {
          if (!exchanges) {
            exchanges = [];
            collaborations.set(row.key, exchanges);
          }
          exchanges.push(...row.steps);
        }
        if (
          row !== focus &&
          !alerts.has(row.key) &&
          !collaborations.has(row.key) &&
          !hasThoughts(row.steps)
        )
          continue;
      } else exchanges = undefined;
      if (row.kind === "notice" && row.redundantAnswered && row !== focus) continue;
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
  return { rows: visible, actions, alerts, collaborations, detached };
}
