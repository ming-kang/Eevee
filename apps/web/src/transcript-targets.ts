import type { ReplyPart } from "@eevee/genui";
import { plainReply, type ReadReply, replyText } from "./genui/readable.ts";
import type { Locale } from "./i18n-core.ts";
import { isMarginal, isThoughtStep, type TranscriptItem, toolAnchor } from "./transcript.ts";
import { compactionSearchSegments } from "./transcript-compaction.ts";
import { BREAK, searchable, visibleText } from "./visible-text.ts";
import { replyThoughtKey } from "./work-steps.ts";
import { stepSearchText } from "./work-summary.ts";
import { taskResultState } from "./worker-task-notices.ts";
import { taskOutcome } from "./worker-tasks-core.ts";

export type TranscriptTarget = { key: string; questionIndex?: number };
export type FindMatch = TranscriptTarget & {
  groupKey?: string;
  occurrence: number;
  block?: HTMLElement;
};
export function focusRow(items: readonly TranscriptItem[], key: string) {
  for (const item of items) {
    if ("taskResults" in item && item.taskResults?.some((result) => result.key === key))
      return { key: item.key, stepKey: key };
    if (item.key === key || (item.kind === "question" && item.toolAnchor === key))
      return { key: item.key };
  }
  for (const item of items) {
    if (item.kind !== "worked") continue;
    const step = item.steps.find((step) =>
      isThoughtStep(step) ? step.key === key : toolAnchor(step) === key,
    );
    if (step) return { key: item.key, stepKey: step.key };
  }
  return;
}

export function focusRowKey(items: readonly TranscriptItem[], key: string) {
  return focusRow(items, key)?.key;
}

export { replyThoughtKey };

type Section = { text: string; target: TranscriptTarget };

function sections(
  row: Exclude<TranscriptItem, { kind: "worked" | "date" | "gap" | "genui-check" | "compaction" }>,
): Section[] {
  const { key } = row;
  if (row.kind === "user") {
    const notes = row.annotations?.flatMap(({ excerpt, feedback }) => [excerpt, feedback]) ?? [];
    const files =
      row.references?.map(({ file, label }) => (file?.kind === "local" ? file.path : label)) ?? [];
    return [{ target: { key }, text: [...notes, row.text, ...files].join(BREAK) }];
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
    if (isMarginal(item)) continue;
    if ("taskResults" in item && item.taskResults) {
      for (const result of item.taskResults) {
        const text = [result.command, result.taskId, taskResultState(result, locale)].join(BREAK);
        collect(inProse(text), { key: result.key }, item.key);
      }
      if (item.kind === "notice") continue;
    }
    if (item.kind === "assistant") {
      if (item.thinking)
        collect(inProse(visibleText(item.thinking)), { key: replyThoughtKey(item.key) });
      const parts = read(item).map(({ kind, text }) => ({ kind, text: visibleText(text) }));
      collect(parts, { key: item.key });
    } else if (item.kind === "notice" && item.task) {
      collect(inProse([taskOutcome(item.task, locale), item.task.command].join(BREAK)), {
        key: item.key,
      });
    } else if (item.kind === "compaction") {
      collect(
        compactionSearchSegments(item, locale).map(({ text }) => ({
          kind: "markdown",
          text: visibleText(text),
        })),
        { key: item.key },
      );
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
          collect(inProse(stepSearchText(part, locale)), { key: part.key }, item.key);
        }
      }
      if (item.liveThinking)
        collect(inProse(visibleText(item.liveThinking)), { key: "thought:streaming" }, item.key);
    }
  }
  return matches;
}

export type SupplementMatch = FindMatch & {
  label: "Thoughts" | "Generating" | "Interactive block";
  excerpt: string;
};

export function supplementMatches(
  rows: readonly TranscriptItem[],
  query: string,
  read: ReadReply,
  blocks: Iterable<{ key: string; text: string; block: HTMLElement }>,
) {
  const needle = searchable(query.trim());
  const hits: SupplementMatch[] = [];
  if (!needle) return hits;
  function collect(
    key: string,
    text: string,
    label: SupplementMatch["label"],
    groupKey?: string,
    block?: HTMLElement,
  ) {
    const visible = visibleText(text);
    const at = searchable(visible).indexOf(needle);
    if (at < 0) return;
    const excerpt = visible
      .slice(Math.max(at - 32, 0), at + needle.length + 48)
      .replaceAll(BREAK, " ")
      .trim();
    hits.push({ key, groupKey, block, label, excerpt, occurrence: 0 });
  }
  for (const row of rows) {
    if (row.kind === "worked") {
      for (const step of row.steps)
        if (isThoughtStep(step)) collect(step.key, step.thinking, "Thoughts", row.key);
      if (row.liveThinking) collect("thought:streaming", row.liveThinking, "Thoughts", row.key);
    } else if (row.kind === "assistant") {
      if (row.thinking) collect(replyThoughtKey(row.key), row.thinking, "Thoughts");
      if (row.streaming && row.text)
        for (const part of read(row)) {
          if (part.kind === "markdown") collect(row.key, part.text, "Generating");
        }
    }
  }
  for (const { key, text, block } of blocks)
    collect(key, text, "Interactive block", undefined, block);
  return hits;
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
    const quotable = item.kind === "assistant" ? { ...item, text: replyText(read, item) } : item;
    for (const { text, target } of sections(quotable))
      normalized.push({ target, text: normalizeForQuoteMatch(text) });
  }
  return targets;
}
