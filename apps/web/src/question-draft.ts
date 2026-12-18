import type { ProjectId, QuestionId, QuestionItem } from "@eevee/protocol";
import { readStorageJson, removeStorage, removeStoragePrefix, writeStorage } from "./storage.ts";

export type QuestionDraft = {
  collapsed: boolean;
  questionIndex: number;
  selections: string[][];
  notes: string[];
};

export function restoreQuestionSelections(
  questions: readonly QuestionItem[],
  selections: readonly (readonly string[])[],
) {
  return questions.map((question, index) => {
    const labels = new Set(question.options?.map((option) => option.label));
    return (selections[index] ?? []).filter((selection) => labels.has(selection));
  });
}

export function questionAnswers(
  questions: readonly QuestionItem[],
  selections: readonly (readonly string[])[],
  notes: readonly string[],
) {
  const restored = restoreQuestionSelections(questions, selections);
  return questions.map((_, index) =>
    [...(restored[index] ?? []), notes[index]?.trim()]
      .filter((answer): answer is string => Boolean(answer))
      .join(", "),
  );
}

export function answersComplete(answers: readonly string[]) {
  return answers.length > 0 && answers.every((answer) => Boolean(answer.trim()));
}

export function emptyQuestionDraft(): QuestionDraft {
  return { collapsed: false, questionIndex: 0, selections: [], notes: [] };
}

function strings(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function restoreDraft(value: unknown): QuestionDraft {
  if (value === null || typeof value !== "object") return emptyQuestionDraft();
  const source = value as Record<string, unknown>;
  return {
    collapsed: source.collapsed === true,
    questionIndex:
      typeof source.questionIndex === "number" &&
      Number.isSafeInteger(source.questionIndex) &&
      source.questionIndex >= 0
        ? source.questionIndex
        : 0,
    selections: Array.isArray(source.selections)
      ? source.selections.map((selection) => strings(selection))
      : [],
    notes: Array.isArray(source.notes)
      ? source.notes.map((note) => (typeof note === "string" ? note : ""))
      : [],
  };
}

export function questionDraftKey(projectId: ProjectId, questionId: QuestionId) {
  return `eevee:question-draft:${JSON.stringify([projectId, questionId])}`;
}

export function clearProjectQuestions(projectId: ProjectId) {
  removeStoragePrefix(`eevee:question-draft:[${JSON.stringify(projectId)},`);
}

export function readQuestionDraft(
  projectId: ProjectId,
  questionId: QuestionId,
  storage?: Pick<Storage, "getItem">,
): QuestionDraft {
  return restoreDraft(readStorageJson(questionDraftKey(projectId, questionId), storage));
}

export function writeQuestionDraft(
  projectId: ProjectId,
  questionId: QuestionId,
  draft: QuestionDraft,
  storage?: Pick<Storage, "setItem">,
) {
  return writeStorage(questionDraftKey(projectId, questionId), JSON.stringify(draft), storage);
}

export function clearQuestionDraft(
  projectId: ProjectId,
  questionId: QuestionId,
  storage?: Pick<Storage, "removeItem">,
) {
  removeStorage(questionDraftKey(projectId, questionId), storage);
}
