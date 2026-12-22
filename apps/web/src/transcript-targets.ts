import type { Locale } from "./i18n-core.ts";
import { isThoughtStep, type TranscriptItem, toolAnchor } from "./transcript.ts";
import {
  toolAction,
  toolDiff,
  toolInProgress,
  toolOperandVerb,
  toolSummary,
} from "./transcript-tools.ts";

export type TranscriptTarget = { key: string; questionIndex?: number };
export type FindMatch = TranscriptTarget & { groupKey?: string; occurrence: number };
export function focusRowKey(items: readonly TranscriptItem[], key: string) {
  return items.find(
    (item) =>
      item.key === key ||
      (item.kind === "question" && item.toolAnchor === key) ||
      (item.kind === "worked" &&
        key.startsWith("tool:") &&
        item.steps.some((step) => toolAnchor(step) === key)),
  )?.key;
}

type Section = { text: string; target: TranscriptTarget };

function sections(row: Exclude<TranscriptItem, { kind: "worked" | "date" | "gap" }>): Section[] {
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

export function findMatches(
  items: readonly TranscriptItem[],
  query: string,
  locale: Locale = "en",
): FindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: FindMatch[] = [];
  function collect(haystack: string, target: TranscriptTarget, groupKey?: string) {
    const text = haystack.toLowerCase();
    for (
      let index = text.indexOf(needle), occurrence = 0;
      index !== -1;
      index = text.indexOf(needle, index + needle.length), occurrence++
    ) {
      matches.push({ ...target, groupKey, occurrence });
    }
  }
  for (const item of items) {
    if (item.kind === "date" || item.kind === "gap") continue;
    if (item.kind !== "worked") {
      for (const part of sections(item)) collect(part.text, part.target);
    } else {
      for (const step of item.steps) {
        if (isThoughtStep(step)) {
          collect(step.thinking, { key: step.key }, item.key);
          continue;
        }
        for (const part of [step, ...(step.children ?? [])]) {
          const action = toolAction(part.name, part, locale);
          const operand =
            action !== undefined &&
            toolOperandVerb(part.name, part, toolInProgress(part.status)) !== undefined;
          collect(
            [
              part.name,
              action,
              operand ? undefined : toolSummary(part),
              toolDiff(part),
              part.output,
            ].join("\n"),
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
): ReadonlyMap<string, TranscriptTarget> {
  const targets = new Map<string, TranscriptTarget>();
  const normalized: Section[] = [];
  for (const item of items) {
    if (item.kind === "gap") {
      normalized.length = 0;
      continue;
    }
    if (
      item.kind === "worked" ||
      item.kind === "compaction" ||
      item.kind === "date" ||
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
    for (const { text, target } of sections(item))
      normalized.push({ target, text: normalizeForQuoteMatch(text) });
  }
  return targets;
}
