import { compile } from "./compile.ts";
import { CATALOG, REPLACEMENTS } from "./components.ts";
import { check, type Interaction, interactionMessage } from "./dry-run.ts";
import { losesContent } from "./errors.ts";
import type { GenuiFence } from "./fence.ts";
import { fileLinks, imageProblem } from "./image-ref.ts";
import { genuiMarkdown } from "./markdown.ts";
import {
  isKept,
  joinReply,
  type ReplyEnd,
  type ReplyPart,
  replyFences,
  splitReply,
} from "./parts.ts";
import type { Shown } from "./render.ts";

type Problem = {
  /** What the user sees. A block can be "whole" and still wrong, as when it reads a field that doesn't exist. */
  readonly shown: Shown;
  readonly line?: number;
  readonly message: string;
} & (
  | { readonly after: string; readonly kind: Interaction["kind"] }
  | { readonly after?: never; readonly kind?: never }
);

export type BlockProblem = Problem & { readonly block: number };

const PROBLEMS_PER_BLOCK = 3;
const CACHED_REPLIES = 100;

function blockProblems({ code, closed }: GenuiFence, end: ReplyEnd): Problem[] {
  if (!closed) {
    if (end === "stopped") return [];
    const message =
      end === "cut-off"
        ? "The block was cut off. Write the whole block again; don't continue it."
        : "The closing fence is missing.";
    return [{ shown: "source", message }];
  }
  const { shown, sound, diagnostics, interaction } = check(code, {
    catalog: CATALOG,
    replacements: REPLACEMENTS,
    tryInteraction: true,
  });
  if (interaction) {
    const {
      tag,
      kind,
      diagnostic: { line },
    } = interaction;
    return [
      {
        shown,
        after: tag,
        kind,
        message: interactionMessage(interaction),
        ...(line !== undefined && { line }),
      },
    ];
  }
  if (sound) return [];
  const losses = diagnostics.filter(losesContent);
  if (!losses.length) return [{ shown: "source", message: "The block renders nothing." }];
  return losses
    .slice(0, PROBLEMS_PER_BLOCK)
    .map(({ message, line }) => ({ shown, message, ...(line !== undefined && { line }) }));
}

export function replyProblems(source: string, end: ReplyEnd = "finished"): BlockProblem[] {
  return replyFences(source).flatMap((fence, index) =>
    blockProblems(fence, end).map((problem) => ({ block: index + 1, ...problem })),
  );
}

/** Links to every image a block may come to show, in its first state or a later one. */
export function blockImages({ code, closed }: GenuiFence): string[] {
  const { fatal, tags } = compile(code, { partial: !closed });
  if (fatal || !tags.has("Image")) return [];
  return fileLinks(code).filter((link) => imageProblem(link) === undefined);
}

export type ReadOptions = { readonly locale?: string; readonly end?: ReplyEnd };

const replies = new Map<string, readonly ReplyPart[]>();

/** A block that can't be shown keeps its source, as on screen. */
export function replyParts(
  source: string,
  { locale, end = "finished" }: ReadOptions = {},
): readonly ReplyPart[] {
  const key = JSON.stringify([locale, end, source]);
  const parts =
    replies.get(key) ??
    splitReply(source, (fence) =>
      isKept(fence, end)
        ? genuiMarkdown(fence.code, { locale, partial: !fence.closed })
        : undefined,
    );
  if (parts.length === 1 && parts[0]?.kind === "markdown") return parts;
  replies.delete(key);
  replies.set(key, parts);
  for (const oldest of replies.keys()) {
    if (replies.size <= CACHED_REPLIES) break;
    replies.delete(oldest);
  }
  return parts;
}

export const readableMarkdown = (source: string, options?: ReadOptions) =>
  joinReply(replyParts(source, options));
