import { QuestionId, type RouterQuestion, type TicketId } from "@eevee/protocol";
import {
  isThoughtStep,
  isToolStep,
  type QuestionRow,
  streamingThought,
  type TranscriptItem,
  toolAnchor,
  type Worked,
  type WorkedStep,
} from "./transcript.ts";
import { asRecord } from "./transcript-tools.ts";

type QuestionIndex = ReadonlyMap<QuestionId, RouterQuestion>;

export const questionKey = (id: QuestionId) => `question:${id}`;

export function questionAttention(
  questions: readonly RouterQuestion[],
  visible: ReadonlySet<QuestionId>,
) {
  const pending = questions.filter(({ status }) => status === "pending");
  const reminders = pending.filter(({ id }) => !visible.has(id));
  return { count: pending.length, next: reminders[0] ?? pending[0], reminders };
}

export function ticketsWaitingForUser(questions: readonly RouterQuestion[]): ReadonlySet<TicketId> {
  return new Set(
    questions.flatMap(({ status, ticketId }) =>
      status === "pending" && ticketId ? [ticketId] : [],
    ),
  );
}

function questionText(item: RouterQuestion) {
  return item.items
    .map(({ question }, index) => [question, item.answers?.[index]].filter(Boolean).join("\n"))
    .join("\n");
}

function row(item: RouterQuestion): QuestionRow {
  return { kind: "question", key: questionKey(item.id), item, text: questionText(item) };
}

function askedQuestionId(step: WorkedStep): QuestionId | undefined {
  if (isThoughtStep(step) || step.name !== "ask_user" || step.status !== "done") return;
  const details = asRecord(step.details);
  if (details.kind !== "ask_user") return;
  const id = asRecord(details.item).id;
  return QuestionId.is(id) ? id : undefined;
}

function askedQuestion(step: WorkedStep, questions: QuestionIndex) {
  const id = askedQuestionId(step);
  return id === undefined ? undefined : questions.get(id);
}

export function referencedQuestionIds(
  rows: readonly TranscriptItem[],
  selectedId?: QuestionId,
): QuestionId[] {
  const ids = new Set<QuestionId>();
  if (selectedId) ids.add(selectedId);
  for (const item of rows) {
    if (item.kind === "notice" && item.questionId) {
      ids.add(item.questionId);
      continue;
    }
    if (item.kind !== "worked") continue;
    for (const step of item.steps) {
      const id = askedQuestionId(step);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

export function unloadedQuestions(
  rows: readonly TranscriptItem[],
  questions: QuestionIndex,
  selectedId?: QuestionId,
): QuestionId[] {
  return referencedQuestionIds(rows, selectedId).filter((id) => !questions.has(id));
}

function workSlice(row: Worked, start: number, end: number): TranscriptItem[] {
  if (start === end) {
    return end === row.steps.length && row.liveThinking
      ? [streamingThought(row.liveThinking, row.live)]
      : [];
  }
  if (!start && end === row.steps.length) return [row];
  const steps = row.steps.slice(start, end);
  const tool = steps.find(isToolStep);
  if (!tool) {
    return steps.flatMap((step) =>
      isThoughtStep(step) ? [{ ...step, kind: "assistant" as const, text: "" }] : [],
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
  previous: ReadonlySet<QuestionId> = new Set(),
  preserveBoundary = false,
): { rows: readonly TranscriptItem[]; seen: ReadonlySet<QuestionId> } {
  if (!rows.length) return { rows, seen: previous };
  if (!questions.size && !rows.some((item) => item.kind === "notice" && item.questionId))
    return { rows, seen: previous };
  let seen: Set<QuestionId> | undefined;
  const result: TranscriptItem[] = [];
  function add(item: RouterQuestion, step?: WorkedStep) {
    if ((seen ?? previous).has(item.id)) return;
    seen ??= new Set(previous);
    seen.add(item.id);
    result.push(step ? { ...row(item), toolAnchor: toolAnchor(step) } : row(item));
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
      add(question, step);
      start = at + 1;
    }
    result.push(...workSlice(item, start, item.steps.length));
  }
  return { rows: result, seen: seen ?? previous };
}

export function missingQuestion(
  questions: QuestionIndex,
  seen: ReadonlySet<QuestionId>,
  id?: QuestionId,
  locating = false,
) {
  if (locating) return undefined;
  const item = id && !seen.has(id) ? questions.get(id) : undefined;
  return item && row(item);
}
