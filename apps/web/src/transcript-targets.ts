import type { ReplyPart } from "@eevee/genui";
import { plainReply, type ReadReply, replyText } from "./genui/readable.ts";
import type { Locale } from "./i18n-core.ts";
import { isMarginal, isThoughtStep, type TranscriptItem, toolAnchor } from "./transcript.ts";
import { BREAK, searchable, visibleText } from "./visible-text.ts";
import { stepContent } from "./work-summary.ts";

export type TranscriptTarget = { key: string; questionIndex?: number };
export type FindMatch = TranscriptTarget & { groupKey?: string; occurrence: number };
export function focusRowKey(items: readonly TranscriptItem[], key: string): string | undefined {
  return items.find(
    (item) =>
      item.key === key ||
      (item.kind === "replaced" && focusRowKey(item.items, key) !== undefined) ||
      (item.kind === "question" && item.toolAnchor === key) ||
      (item.kind === "worked" &&
        key.startsWith("tool:") &&
        item.steps.some((step) => toolAnchor(step) === key)),
  )?.key;
}

type Section = { text: string; target: TranscriptTarget };

function sections(
  row: Exclude<TranscriptItem, { kind: "worked" | "date" | "gap" | "genui-check" | "replaced" }>,
): Section[] {
  const { key } = row;
  if (row.kind === "user" && row.annotations?.length) {
    return [
      {
        target: { key },
        text: [...row.annotations.flatMap((item) => [item.excerpt, item.feedback]), row.text].join(
          "\n",
        ),
      },
    ];
  }
  if (row.kind !== "question") return [{ text: row.text, target: { key } }];
  return row.item.items.map(({ question }, questionIndex) => ({
    target: { key, questionIndex },
    text: [question, row.item.answers?.[questionIndex]].join("\n"),
  }));
}

const inProse = (text: string): ReplyPart[] => [{ kind: "markdown", text }];

/** A block counts once however often it matches: its controls have no text of their own to mark. */
function countIn({ kind, text }: ReplyPart, needle: string) {
  const count = searchable(text).split(needle).length - 1;
  return kind === "block" ? Math.min(count, 1) : count;
}

export function findMatches(
  items: readonly TranscriptItem[],
  query: string,
  locale: Locale = "en",
  read: ReadReply = plainReply,
): FindMatch[] {
  const needle = searchable(query.trim());
  if (!needle) return [];
  const matches: FindMatch[] = [];
  function collect(parts: readonly ReplyPart[], target: TranscriptTarget, groupKey?: string) {
    const count = parts.reduce((sum, part) => sum + countIn(part, needle), 0);
    for (let occurrence = 0; occurrence < count; occurrence++)
      matches.push({ ...target, groupKey, occurrence });
  }
  for (const item of items) {
    if (isMarginal(item) || item.kind === "replaced") continue;
    if (item.kind === "assistant") {
      const parts = read(item.text).map(({ kind, text }) => ({ kind, text: visibleText(text) }));
      collect(parts, { key: item.key });
    } else if (item.kind !== "worked") {
      for (const { text, target } of sections(item))
        collect(inProse(item.kind === "user" ? text : visibleText(text)), target);
    } else {
      for (const step of item.steps) {
        if (isThoughtStep(step)) {
          collect(inProse(visibleText(step.thinking)), { key: step.key }, item.key);
          continue;
        }
        for (const part of [step, ...(step.children ?? [])]) {
          const { label, detail, command, code, given, diff } = stepContent(part, locale);
          collect(
            inProse(
              [label, command || detail, code, given, diff, part.output]
                .filter(Boolean)
                .join(BREAK),
            ),
            { key: part.key },
            item.key,
          );
        }
      }
    }
  }
  return matches;
}

function normalizeForQuoteMatch(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function buildQuotedTargets(
  items: readonly TranscriptItem[],
  extractQuote: (text: string) => string | undefined,
  read: ReadReply = plainReply,
): ReadonlyMap<string, TranscriptTarget> {
  const targets = new Map<string, TranscriptTarget>();
  const normalized: Section[] = [];
  for (const item of items) {
    if (item.kind === "gap") {
      normalized.length = 0;
      continue;
    }
    if (
      isMarginal(item) ||
      item.kind === "worked" ||
      item.kind === "compaction" ||
      item.kind === "replaced" ||
      item.kind === "error"
    ) {
      continue;
    }
    if (item.kind === "user" && item.text) {
      const quote = extractQuote(item.text);
      if (quote) {
        const needle = normalizeForQuoteMatch(quote);
        if (needle) {
          for (let i = normalized.length - 1; i >= 0; i--) {
            const candidate = normalized[i];
            if (candidate?.text.includes(needle)) {
              targets.set(item.key, candidate.target);
              break;
            }
          }
        }
      }
    }
    const quotable =
      item.kind === "assistant" ? { ...item, text: replyText(read, item.text) } : item;
    for (const { text, target } of sections(quotable))
      normalized.push({ target, text: normalizeForQuoteMatch(text) });
  }
  return targets;
}
