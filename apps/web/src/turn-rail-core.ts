import type { TranscriptItem } from "./transcript.ts";

export type TurnPreview = { key: string; question: string; answer: string };

const QUESTION_CHARS = 160;
const ANSWER_CHARS = 280;

export function previewText(text: string, max: number): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/[#*_`>|[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function turnPreviews(items: readonly TranscriptItem[]): TurnPreview[] {
  const turns: TurnPreview[] = [];
  for (const item of items) {
    if (item.kind === "user") {
      const question = previewText(item.text, QUESTION_CHARS);
      if (question) turns.push({ key: item.key, question, answer: "" });
      continue;
    }
    const current = turns.at(-1);
    if (!current || current.answer || item.kind !== "assistant" || item.interim) continue;
    current.answer = previewText(item.text, ANSWER_CHARS);
  }
  return turns;
}

export function activeTurnIndex(tops: readonly number[], anchor: number, atEnd: boolean): number {
  if (tops.length === 0) return -1;
  if (atEnd) return tops.length - 1;
  let active = 0;
  tops.forEach((top, index) => {
    if (top <= anchor) active = index;
  });
  return active;
}
