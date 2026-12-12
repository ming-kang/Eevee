import type { QuestionItem } from "@eevee/protocol";

export type QuestionChoice = {
  label: string;
  description?: string;
  preview?: string;
  recommended: boolean;
};

export function questionChoices(question: QuestionItem): QuestionChoice[] {
  const recommended = question.recommended?.trim().toLowerCase();
  return (question.options ?? []).map((option) => {
    const choice = typeof option === "string" ? { label: option } : option;
    return { ...choice, recommended: choice.label.trim().toLowerCase() === recommended };
  });
}
