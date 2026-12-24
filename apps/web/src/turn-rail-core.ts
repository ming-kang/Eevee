import { plainText } from "@eevee/protocol";
import { plainReply, type ReadReply, replyText } from "./genui/readable.ts";
import type { TranscriptItem } from "./transcript.ts";

type TurnPreview = { key: string; question: string; answer: string };

const QUESTION_CHARS = 160;
const ANSWER_CHARS = 280;

export function turnPreviews(
  items: readonly TranscriptItem[],
  read: ReadReply = plainReply,
): TurnPreview[] {
  const turns: TurnPreview[] = [];
  let current: TurnPreview | undefined;
  for (const item of items) {
    if (item.kind === "gap") current = undefined;
    if (item.kind === "user") {
      const first = item.annotations?.[0];
      const question = plainText(item.text.trim() || first?.feedback || first?.excerpt || "").slice(
        0,
        QUESTION_CHARS,
      );
      current = question ? { key: item.key, question, answer: "" } : undefined;
      if (current) turns.push(current);
      continue;
    }
    if (!current || current.answer || item.kind !== "assistant" || item.interim) continue;
    current.answer = plainText(replyText(read, item.text)).slice(0, ANSWER_CHARS);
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

export function revealScrollTop(
  scrollTop: number,
  viewHeight: number,
  top: number,
  height: number,
) {
  if (top >= scrollTop && top + height <= scrollTop + viewHeight) return scrollTop;
  return Math.max(0, top - (viewHeight - height) / 2);
}
