import { type InboxItem, parseAskUserToolDetails } from "@eevee/protocol";
import type { Decision, TranscriptItem, Worked, WorkedStep } from "./transcript.ts";

type InboxIndex = ReadonlyMap<string, InboxItem>;

function decision(item: InboxItem): Decision {
  const { payload } = item;
  const text =
    payload.kind === "question"
      ? payload.items
          .map(({ question }, i) => [question, payload.answers?.[i]].join("\n"))
          .join("\n")
      : [payload.kind === "review" ? payload.summary : payload.message, payload.response].join(
          "\n",
        );
  return { kind: "decision", key: `inbox:${item.id}`, item, text };
}

function askedItem(step: WorkedStep, inbox: InboxIndex) {
  if (step.kind === "thought" || step.name !== "ask_user" || step.status !== "done") return;
  const details = parseAskUserToolDetails(step.details);
  return details && inbox.get(details.item.id);
}

function workSlice(row: Worked, start: number, end: number): TranscriptItem[] {
  if (start === end) return [];
  if (!start && end === row.steps.length) return [row];
  const steps = row.steps.slice(start, end);
  const tool = steps.find((step) => step.kind !== "thought");
  if (!tool) {
    return steps.flatMap((step) =>
      step.kind === "thought"
        ? [{ ...step, kind: "assistant" as const, text: step.text ?? "" }]
        : [],
    );
  }
  const live = row.live && end === row.steps.length;
  return [
    {
      ...row,
      key: `worked:${tool.key}`,
      steps,
      live,
      liveThinking: live ? row.liveThinking : undefined,
      durationMs: steps.length === 1 ? tool.durationMs : undefined,
    },
  ];
}

export function inboxRows(
  rows: readonly TranscriptItem[],
  inbox: InboxIndex,
  previous: ReadonlySet<string> = new Set(),
): { rows: readonly TranscriptItem[]; seen: ReadonlySet<string> } {
  if (!inbox.size || !rows.length) return { rows, seen: previous };
  const seen = new Set(previous);
  const result: TranscriptItem[] = [];
  function add(item: InboxItem) {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    result.push(decision(item));
  }
  for (const row of rows) {
    if (row.kind === "notice" && row.inboxId) {
      const item = inbox.get(row.inboxId);
      if (item && item.status !== "pending") {
        add(item);
        continue;
      }
    }
    if (row.kind !== "worked") {
      result.push(row);
      continue;
    }
    let start = 0;
    for (const [at, step] of row.steps.entries()) {
      const item = askedItem(step, inbox);
      if (!item) continue;
      result.push(...workSlice(row, start, at));
      add(item);
      start = at + 1;
    }
    result.push(...workSlice(row, start, row.steps.length));
  }
  return { rows: result, seen };
}

export function missingDecision(inbox: InboxIndex, seen: ReadonlySet<string>, id?: string) {
  const item = id && !seen.has(id) ? inbox.get(id) : undefined;
  return item && decision(item);
}
