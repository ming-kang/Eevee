import { groupChatWork } from "./chat-work.ts";
import {
  isToolStep,
  type Prose,
  streamingThought,
  type TranscriptItem,
  toolAnchor,
  type Worked,
  type WorkedStep,
} from "./transcript.ts";
import { focusRow } from "./transcript-targets.ts";

export function workerSpeaker(row: Prose) {
  if (!row.text.trim()) return;
  if (row.kind === "notice" && row.from === "router") return "Router";
  if (
    row.kind === "assistant" &&
    !row.interim &&
    !row.streaming &&
    !row.failedAttempt &&
    !row.completion
  )
    return "Worker";
}

function splitWork(row: Worked, output: TranscriptItem[]) {
  let steps: WorkedStep[] = [];
  function flush(live: boolean) {
    const first = steps.find(isToolStep) ?? steps[0];
    if (first) {
      output.push({
        kind: "worked",
        key: `worked:${first.key}`,
        steps,
        live,
        autoOpen: false,
        startedAt: first.at ?? row.startedAt,
        liveThinking: live ? row.liveThinking : undefined,
      });
      steps = [];
    } else if (live && row.liveThinking) output.push(streamingThought(row.liveThinking, live));
  }
  for (const step of row.steps) {
    if (isToolStep(step)) {
      if (step.name === "end_turn" && step.status !== "failed") continue;
      if (step.name === "message_router" && step.status === "done") {
        const message = step.args?.message;
        const key = toolAnchor(step);
        if (key && typeof message === "string" && message.trim()) {
          flush(false);
          output.push({ kind: "assistant", key, text: message.trim(), at: step.at });
          continue;
        }
      }
    }
    steps.push(step);
  }
  flush(row.live);
}

export function workerExchange(rows: readonly TranscriptItem[]) {
  const output: TranscriptItem[] = [];
  for (const row of rows) {
    if (row.kind === "worked") splitWork(row, output);
    else if (row.kind === "notice" && row.from === "router" && !row.text.trim()) {
      if (row.references?.length) output.push({ ...row, from: undefined, text: "" });
    } else output.push(row);
  }
  return groupChatWork(output);
}

export function workerFocus(rows: readonly TranscriptItem[], key: string) {
  const exact = focusRow(rows, key);
  if (exact || !/^\d+:\d+$/.test(key)) return exact;
  const message = rows.find(
    (row) => row.kind === "assistant" && row.key.startsWith(`tool:${key}:`),
  );
  if (message) return { key: message.key };
  for (const row of rows) {
    if (row.kind !== "worked") continue;
    const step = row.steps.find((step) => isToolStep(step) && step.entryKey === key);
    if (step) return { key: row.key, stepKey: step.key };
  }
}
