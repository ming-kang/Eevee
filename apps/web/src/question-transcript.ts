import type { RouterQuestion } from "@eevee/protocol";
import {
  asRecord,
  type QuestionRow,
  streamingThought,
  type TranscriptItem,
  type Worked,
  type WorkedStep,
} from "./transcript.ts";

type QuestionIndex = ReadonlyMap<string, RouterQuestion>;

export const questionKey = (id: string) => `question:${id}`;

function questionText(item: RouterQuestion) {
  return item.items
    .map(({ question }, index) => [question, item.answers?.[index]].filter(Boolean).join("\n"))
    .join("\n");
}

function row(item: RouterQuestion): QuestionRow {
  return { kind: "question", key: questionKey(item.id), item, text: questionText(item) };
}

function askedQuestion(step: WorkedStep, questions: QuestionIndex) {
  if (step.kind === "thought" || step.name !== "ask_user" || step.status !== "done") return;
  const details = asRecord(step.details);
  if (details.kind !== "ask_user") return;
  const id = asRecord(details.item).id;
  return typeof id === "string" ? questions.get(id) : undefined;
}

function workSlice(row: Worked, start: number, end: number): TranscriptItem[] {
  if (start === end) {
    return end === row.steps.length && row.liveThinking
      ? [streamingThought(row.liveThinking, row.live)]
      : [];
  }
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

export function questionRows(
  rows: readonly TranscriptItem[],
  questions: QuestionIndex,
  previous: ReadonlySet<string> = new Set(),
  preserveBoundary = false,
): { rows: readonly TranscriptItem[]; seen: ReadonlySet<string> } {
  if (!rows.length) return { rows, seen: previous };
  if (!questions.size && !rows.some((item) => item.kind === "notice" && item.questionId))
    return { rows, seen: previous };
  const seen = new Set(previous);
  const result: TranscriptItem[] = [];
  function add(item: RouterQuestion) {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    result.push(row(item));
  }
  for (const item of rows) {
    if (item.kind === "notice" && item.questionId) {
      const question = questions.get(item.questionId);
      if (question) add(question);
      if (preserveBoundary) result.push(item);
      continue;
    }
    if (item.kind !== "worked") {
      result.push(item);
      continue;
    }
    let start = 0;
    for (const [at, step] of item.steps.entries()) {
      const question = askedQuestion(step, questions);
      if (!question) continue;
      result.push(...workSlice(item, start, at));
      add(question);
      start = at + 1;
    }
    result.push(...workSlice(item, start, item.steps.length));
  }
  return { rows: result, seen: seen.size === previous.size ? previous : seen };
}

export function missingQuestion(
  questions: QuestionIndex,
  seen: ReadonlySet<string>,
  id?: string,
  canLoadEarlier = false,
) {
  if (canLoadEarlier) return undefined;
  const item = id && !seen.has(id) ? questions.get(id) : undefined;
  return item && row(item);
}
