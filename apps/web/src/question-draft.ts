import type { ProjectId, QuestionId, QuestionItem } from "@eevee/protocol";
import { readStorageJson, removeStorage, removeStoragePrefix, writeStorage } from "./storage.ts";

export type QuestionDraft = {
  collapsed: boolean;
  questionIndex: number;
  selections: string[][];
  own: string[];
  ownChosen: boolean[];
  notes: string[];
};

type Answering = Pick<QuestionDraft, "selections" | "own" | "ownChosen" | "notes">;

export function restoreQuestionSelections(
  questions: readonly QuestionItem[],
  selections: readonly (readonly string[])[],
) {
  return questions.map((question, index) => {
    const labels = new Set(question.options?.map((option) => option.label));
    return (selections[index] ?? []).filter((selection) => labels.has(selection));
  });
}

export function questionAnswers(questions: readonly QuestionItem[], draft: Answering) {
  const restored = restoreQuestionSelections(questions, draft.selections);
  return questions.map(({ options }, index) => {
    const own = draft.own[index]?.trim() ?? "";
    if (!options?.length) return own;
    const listed = restored[index] ?? [];
    const answer = [...listed, draft.ownChosen[index] ? own : ""].filter(Boolean).join(", ");
    const note = listed.length ? (draft.notes[index]?.trim() ?? "") : "";
    return [answer, note].filter(Boolean).join(" — ");
  });
}

export function chooseOption(
  draft: QuestionDraft,
  index: number,
  choice: { readonly label: string } | "own",
  multiSelect = false,
): QuestionDraft {
  const listed = draft.selections[index] ?? [];
  const own = draft.ownChosen[index] ?? false;
  if (choice === "own") {
    return {
      ...draft,
      ownChosen: replaceAt(draft.ownChosen, index, !own, false),
      selections: replaceAt(draft.selections, index, multiSelect ? listed : [], []),
    };
  }
  const selected = listed.includes(choice.label)
    ? listed.filter((label) => label !== choice.label)
    : [...(multiSelect ? listed : []), choice.label];
  return {
    ...draft,
    ownChosen: replaceAt(draft.ownChosen, index, multiSelect && own, false),
    selections: replaceAt(draft.selections, index, selected, []),
  };
}

export function replaceAt<T>(values: readonly T[], index: number, value: T, blank: T): T[] {
  const length = Math.max(values.length, index + 1);
  return Array.from({ length }, (_, at) => (at === index ? value : (values[at] ?? blank)));
}

export function answersComplete(answers: readonly string[]) {
  return answers.length > 0 && answers.every((answer) => Boolean(answer.trim()));
}

export function emptyQuestionDraft(): QuestionDraft {
  return { collapsed: false, questionIndex: 0, selections: [], own: [], ownChosen: [], notes: [] };
}

function strings(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function restoreDraft(value: unknown): QuestionDraft {
  if (value === null || typeof value !== "object") return emptyQuestionDraft();
  const source = value as Record<string, unknown>;
  const texts = (field: unknown) =>
    Array.isArray(field) ? field.map((text) => (typeof text === "string" ? text : "")) : [];
  const selections = Array.isArray(source.selections)
    ? source.selections.map((selection) => strings(selection))
    : [];
  const notes = texts(source.notes);
  const beforeOwn = !("own" in source);
  const wasOwn = (index: number) => beforeOwn && !selections[index]?.length;
  return {
    collapsed: source.collapsed === true,
    questionIndex:
      typeof source.questionIndex === "number" &&
      Number.isSafeInteger(source.questionIndex) &&
      source.questionIndex >= 0
        ? source.questionIndex
        : 0,
    selections,
    own: beforeOwn ? notes.map((note, index) => (wasOwn(index) ? note : "")) : texts(source.own),
    ownChosen: beforeOwn
      ? notes.map((note, index) => wasOwn(index) && !!note)
      : Array.isArray(source.ownChosen)
        ? source.ownChosen.map((chosen) => chosen === true)
        : [],
    notes: notes.map((note, index) => (wasOwn(index) ? "" : note)),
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
