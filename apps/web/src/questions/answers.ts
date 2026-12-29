import type { QuestionItem } from "@eevee/protocol";

export type Draft = {
  selected: string[];
  custom: string;
  includeCustom: boolean;
  note: string;
};

export function emptyDraft(): Draft {
  return { selected: [], custom: "", includeCustom: false, note: "" };
}

export function selectOption(draft: Draft, item: QuestionItem, label: string): Draft {
  const selected = draft.selected.includes(label)
    ? draft.selected.filter((value) => value !== label)
    : [...(item.multiSelect ? draft.selected : []), label];
  return { ...draft, selected, includeCustom: !!item.multiSelect && draft.includeCustom };
}

export function serializeAnswers(items: readonly QuestionItem[], drafts: readonly Draft[]) {
  return items.map((item, index) => {
    const draft = drafts[index];
    if (!draft) return "";
    const custom = draft.custom.trim();
    if (!item.options?.length) return custom;
    if (draft.includeCustom && !custom) return "";
    const choices = draft.selected.filter((value) =>
      item.options?.some((option) => option.label === value),
    );
    const note = choices.length ? draft.note.trim() : "";
    if (draft.includeCustom) choices.push(custom);
    return [choices.join(", "), note].filter(Boolean).join(" — ");
  });
}

export function answersComplete(answers: readonly string[]) {
  return answers.length > 0 && answers.every((answer) => /\S/.test(answer));
}
