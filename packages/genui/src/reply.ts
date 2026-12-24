import { CATALOG, REPLACEMENTS } from "./components.ts";
import { losesContent } from "./errors.ts";
import type { GenuiFence } from "./fence.ts";
import { genuiMarkdown } from "./markdown.ts";
import { joinReply, type ReplyPart, replyFences, splitReply } from "./parts.ts";
import { check } from "./render.ts";

export type ReplyEnd = "finished" | "stopped" | "cut-off";
export type BlockProblem = {
  readonly block: number;
  readonly shown: "partly" | "source";
  readonly line?: number;
  readonly message: string;
};

const PROBLEMS_PER_BLOCK = 3;
const CACHED_REPLIES = 100;

function blockProblems({ code, closed }: GenuiFence, end: ReplyEnd): Omit<BlockProblem, "block">[] {
  if (!closed) {
    if (end === "stopped") return [];
    const message =
      end === "cut-off"
        ? "The block was cut off. Write the whole block again; don't continue it."
        : "The closing fence is missing.";
    return [{ shown: "source", message }];
  }
  const { shown, diagnostics } = check(code, { catalog: CATALOG, replacements: REPLACEMENTS });
  if (shown === "whole") return [];
  if (!diagnostics.length) return [{ shown: "source", message: "The block renders nothing." }];
  return diagnostics
    .filter(losesContent)
    .slice(0, PROBLEMS_PER_BLOCK)
    .map(({ message, line }) => ({ shown, message, ...(line !== undefined && { line }) }));
}

export function replyProblems(source: string, end: ReplyEnd = "finished"): BlockProblem[] {
  return replyFences(source).flatMap((fence, index) =>
    blockProblems(fence, end).map((problem) => ({ block: index + 1, ...problem })),
  );
}

const replies = new Map<string, readonly ReplyPart[]>();

/** A block that can't be shown keeps its source, as on screen. */
export function replyParts(source: string, locale?: string): readonly ReplyPart[] {
  const key = `${locale ?? ""}\n${source}`;
  const parts = replies.get(key) ?? splitReply(source, (code) => genuiMarkdown(code, locale));
  if (parts.length === 1 && parts[0]?.kind === "markdown") return parts;
  replies.delete(key);
  replies.set(key, parts);
  for (const oldest of replies.keys()) {
    if (replies.size <= CACHED_REPLIES) break;
    replies.delete(oldest);
  }
  return parts;
}

export const readableMarkdown = (source: string, locale?: string) =>
  joinReply(replyParts(source, locale));
