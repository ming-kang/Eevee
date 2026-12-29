import type { TaskNotification } from "@eevee/protocol";
import { groupChatWork } from "./chat-work.ts";
import { type Locale, translate } from "./i18n-core.ts";
import type { TranscriptItem } from "./transcript.ts";
import { TASK_STATUS_LABELS, taskDisplayLabel } from "./worker-tasks-core.ts";

export type TaskResultItem = TaskNotification & { key: string; at?: number };

export function isPureSuccessResult(item: TranscriptItem) {
  return (
    item.kind === "notice" &&
    item.task?.status === "completed" &&
    !item.taskResults?.some(({ status }) => status !== "completed")
  );
}

export function taskResultLabel(command: string): string {
  return taskDisplayLabel(command);
}

export function taskResultState({ status, exitCode, error }: TaskNotification, locale: Locale) {
  if (status !== "failed") return translate(locale, TASK_STATUS_LABELS[status]);
  if (exitCode !== undefined) return translate(locale, "Exit code {code}", { code: exitCode });
  const reason = error?.trim().split(/\r?\n/, 1)[0];
  const label = translate(locale, "Failed");
  if (!reason) return label;
  return `${label} · ${reason.length > 48 ? `${reason.slice(0, 47)}…` : reason}`;
}

export function mergeWorkerTaskResults(rows: readonly TranscriptItem[]) {
  const output: TranscriptItem[] = [];
  const results = new Map<string, TaskResultItem>();
  let root = -1;
  function finish() {
    const first = output[root];
    if (
      (first?.kind === "worked" || first?.kind === "notice") &&
      results.size &&
      results.size !== first.taskResults?.length
    )
      output[root] = { ...first, taskResults: [...results.values()] };
    results.clear();
    root = -1;
  }
  for (const row of rows) {
    if (row.kind === "worked") {
      if (output[root]?.kind !== "worked") finish();
      if (root < 0) root = output.length;
      output.push(row);
    } else if (row.kind === "notice" && row.task) {
      if (output[root]?.kind === "worked" && !isPureSuccessResult(row)) finish();
      if (root < 0) {
        root = output.length;
        output.push(row);
      }
      if (!row.taskResults) results.set(row.key, { ...row.task, key: row.key, at: row.at });
    } else {
      finish();
      output.push(row);
      continue;
    }
    for (const result of row.taskResults ?? []) results.set(result.key, result);
  }
  finish();
  return groupChatWork(output);
}
