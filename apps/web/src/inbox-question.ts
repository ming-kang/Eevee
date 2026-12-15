import type { QuestionItem } from "@eevee/protocol";
import { readStorageJson, removeStorage, writeStorage } from "./storage.ts";

type QuestionChoice = {
  value: string;
  label: string;
  description?: string;
  preview?: string;
  recommended: boolean;
};

export type InboxDecisionDraft = {
  collapsed: boolean;
  questionIndex: number;
  selections: string[][];
  notes: string[];
  response: string;
};

const recommendationMarkers = /[(（]\s*(?:recommended|推荐)\s*[)）]/giu;
const recommendationMarker = /[(（]\s*(?:recommended|推荐)\s*[)）]/iu;

function choiceLabel(label: string) {
  if (!recommendationMarker.test(label)) return label;
  const display = label.replace(recommendationMarkers, "").trim();
  return display || label;
}

function legacyChoiceLabel(label: string) {
  return label.replace(recommendationMarkers, " ").replace(/\s+/g, " ").trim();
}

export function questionChoices(question: QuestionItem): QuestionChoice[] {
  const recommended = question.recommended
    ? choiceLabel(question.recommended).toLocaleLowerCase()
    : undefined;
  return (question.options ?? []).map((option) => {
    const choice = typeof option === "string" ? { label: option } : option;
    const label = choiceLabel(choice.label);
    const marked = recommendationMarker.test(choice.label);
    return {
      ...choice,
      value: choice.label,
      label,
      recommended: marked || label.toLocaleLowerCase() === recommended,
    };
  });
}

export function restoreQuestionSelections(
  questions: readonly QuestionItem[],
  selections: readonly (readonly string[])[],
) {
  return questions.map((question, index) => {
    const choices = questionChoices(question);
    const exact = new Set(choices.map((choice) => choice.value));
    return (selections[index] ?? []).flatMap((selection) => {
      if (exact.has(selection)) return [selection];
      const matches = choices.filter((choice) => legacyChoiceLabel(choice.value) === selection);
      const match = matches.length === 1 ? matches[0] : undefined;
      return match ? [match.value] : [];
    });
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

export function emptyInboxDraft(): InboxDecisionDraft {
  return { collapsed: false, questionIndex: 0, selections: [], notes: [], response: "" };
}

function strings(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function restoreDraft(value: unknown): InboxDecisionDraft {
  if (value === null || typeof value !== "object") return emptyInboxDraft();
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
    response: typeof source.response === "string" ? source.response : "",
  };
}

function sessionStore() {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

export function inboxDraftKey(projectId: string, itemId: string) {
  return `eevee:inbox-decision:${JSON.stringify([projectId, itemId])}`;
}

export function readInboxDraft(
  projectId: string,
  itemId: string,
  storage: Pick<Storage, "getItem"> | undefined = sessionStore(),
): InboxDecisionDraft {
  return storage
    ? restoreDraft(readStorageJson(inboxDraftKey(projectId, itemId), storage))
    : emptyInboxDraft();
}

export function writeInboxDraft(
  projectId: string,
  itemId: string,
  draft: InboxDecisionDraft,
  storage: Pick<Storage, "setItem"> | undefined = sessionStore(),
) {
  return storage
    ? writeStorage(inboxDraftKey(projectId, itemId), JSON.stringify(draft), storage)
    : false;
}

export function clearInboxDraft(
  projectId: string,
  itemId: string,
  storage: Pick<Storage, "removeItem"> | undefined = sessionStore(),
) {
  if (storage) removeStorage(inboxDraftKey(projectId, itemId), storage);
}
