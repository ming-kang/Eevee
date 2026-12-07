import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  CompactionTask,
  type ConversationId,
  type DocumentReader,
  defineExtension,
  defineTool,
  type Extension,
  hook,
  section,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { arr, int, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { ENTRY_PAGE, ingestEntries } from "./dreamer.ts";
import { type LeafKind, MEMORY_TOOL } from "./leaf.ts";
import { endOf, labelOf, spanAt, splitSpan } from "./span.ts";
import type { MemoryStore } from "./store.ts";
import {
  composeView,
  lineOf,
  PENDING_LINE,
  parseMemorySpans,
  type RecallBudget,
  spanText,
} from "./view.ts";

export {
  Dreamer,
  type DreamerDeps,
  type DreamerErrorInfo,
  type DreamerStatus,
  ENTRY_PAGE,
  type EntryPager,
  ingestEntries,
} from "./dreamer.ts";
export {
  type Leaf,
  type LeafDraft,
  type LeafKind,
  leafOf,
  MEMORY_TOOL,
  proseOf,
  sourceOf,
} from "./leaf.ts";
export {
  canMerge,
  covers,
  endOf,
  isLeftHalf,
  labelOf,
  leafSpan,
  maximalSpans,
  mergeDue,
  parentOf,
  parseLabel,
  partnerOf,
  type Span,
  spanAt,
  splitSpan,
} from "./span.ts";
export {
  accumulateUsage,
  addUsage,
  MemoryBucketDoc,
  type MemoryBucketState,
  MemoryMetaDoc,
  type MemoryMetaState,
  MemoryStore,
  type NodeUsage,
  type SearchHit,
} from "./store.ts";
export {
  createSummarizer,
  SUMMARY_PROMPT,
  type Summarize,
  type SummarizerModelChoice,
  type SummaryResult,
  type SummaryTask,
} from "./summarizer.ts";
export { clipMiddle, estimateTokens, fitTokens, oneLine } from "./text.ts";
export {
  type Budget,
  compactionBudget,
  composeView,
  DEFAULT_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  effectiveContextTokens,
  fold,
  LINE_TOKENS,
  leafPreview,
  lineOf,
  MAX_MEMORY_VIEW_RATIO,
  MAX_WORKER_KEEP_RATIO,
  type MemoryNodeReader,
  type MemoryView,
  type MemoryViewStore,
  PENDING_LINE,
  parseMemorySpans,
  type RecallBudget,
  recallBudget,
  spanText,
} from "./view.ts";

export const MEMORY_EXTENSION = "eevee.memory";

export type MemoryBinding = {
  readonly store: MemoryStore;
  budget(): RecallBudget;
  sync?(context: Context): Promise<void>;
  opening?(reader: DocumentReader, context: Context): Promise<string | undefined>;
};

export type MemoryExtensionOptions = {
  resolve(conversationId: ConversationId): MemoryBinding | undefined;
};

export type MemoryRowDetail = {
  readonly start: number;
  readonly size: number;
  readonly span: string;
  readonly kind?: LeafKind;
  readonly at?: number;
  readonly pending?: boolean;
  readonly text: string;
};

export type MemoryZoomToolDetails =
  | {
      readonly kind: "memory_zoom";
      readonly mode: "leaf";
      readonly span: string;
      readonly start: number;
      readonly size: 1;
      readonly leafKind: LeafKind;
      readonly at: number;
      readonly text: string;
    }
  | {
      readonly kind: "memory_zoom";
      readonly mode: "branch";
      readonly span: string;
      readonly start: number;
      readonly size: number;
      readonly rows: MemoryRowDetail[];
    };

export type MemorySearchToolDetails = {
  readonly kind: "memory_search";
  readonly query: string;
  readonly hits: MemoryRowDetail[];
  readonly nextBefore?: number;
};

const SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const OVERFLOW = 2;

const GUIDE = `Your memory of this conversation is a binary tree of one-line summaries. Once the context grows long, its older part is replaced by <memory>: lines covering every message before the ones you still see, oldest first. Recent lines cover one message each; older lines cover more.

  id+n|text   the n messages from message id on, summarized

- memory(action="zoom", id, n) opens line id+n into the two lines it was made from; omit n (or pass n=1) to read message id whole.
- memory(action="search", query) finds messages holding every word, newest first; use the zoom action on a hit to read it.

Before you act on, guess at or ask about something from the past, look it up: search for exact names, paths, numbers and errors, and zoom to follow a line. The newest mention of a thing is the truth. Summaries keep little of tool output, so say in your replies what you learned that will matter later.`;

const LEAF_KIND_SCHEMA = union([lit("user"), lit("assistant"), lit("tool")]);

const ZOOM_OUTPUT_SCHEMA = union([
  obj({
    kind: lit("leaf"),
    id: int({ minimum: 0 }),
    n: lit(1),
    leafKind: LEAF_KIND_SCHEMA,
    at: num(),
    text: str(),
  }),
  obj({
    kind: lit("branch"),
    id: int({ minimum: 0 }),
    n: int({ minimum: 2 }),
    children: arr(
      obj({
        id: int({ minimum: 0 }),
        n: int({ minimum: 1 }),
        line: str(),
        text: str(),
      }),
    ),
  }),
]);

const SEARCH_OUTPUT_SCHEMA = obj({
  query: str(),
  hits: arr(
    obj({
      id: int({ minimum: 0 }),
      kind: LEAF_KIND_SCHEMA,
      at: num(),
      snippet: str(),
    }),
  ),
  nextBefore: opt(int({ minimum: 1 })),
});

export function createMemoryExtension(options: MemoryExtensionOptions): Extension {
  function zoom(
    binding: MemoryBinding,
    id: number,
    size: number,
  ): ToolExecutionResult<MemoryZoomToolDetails> {
    const span = spanAt(id, size);
    if (span === undefined) {
      return errorResult(
        `${id}+${size} is not a line: n is a power of two and id a multiple of n.`,
      );
    }
    const count = binding.store.leafCount();
    if (count === 0) {
      return errorResult("No messages are in memory yet.");
    }
    if (endOf(span) > count) {
      return errorResult(
        `Messages ${span.start} to ${endOf(span) - 1} are not all in memory yet; the newest is ${count - 1}.`,
      );
    }
    if (span.size === 1) {
      const leaf = binding.store.leaf(span.start);
      if (leaf === undefined) return errorResult(`Message ${span.start} is not in memory.`);
      return {
        output: [
          {
            type: "text",
            text: `${span.start}+1|${leaf.kind} · ${formatTime(leaf.at)}\n${leaf.text}`,
          },
        ],
        structuredOutput: {
          kind: "leaf",
          id: span.start,
          n: 1,
          leafKind: leaf.kind,
          at: leaf.at,
          text: leaf.text,
        },
        details: {
          kind: "memory_zoom",
          mode: "leaf",
          span: `${span.start}+1`,
          start: span.start,
          size: 1,
          leafKind: leaf.kind,
          at: leaf.at,
          text: leaf.text,
        },
      };
    }
    const entries = splitSpan(span).map((child) => {
      const pending = binding.store.node(child) === undefined;
      const childLeaf = child.size === 1 ? binding.store.leaf(child.start) : undefined;
      const text = spanText(binding.store, child) ?? PENDING_LINE;
      return {
        child: {
          id: child.start,
          n: child.size,
          line: lineOf(binding.store, child),
          text,
        },
        row: {
          start: child.start,
          size: child.size,
          span: labelOf(child),
          ...(childLeaf === undefined ? {} : { kind: childLeaf.kind, at: childLeaf.at }),
          ...(pending ? { pending: true } : {}),
          text,
        } satisfies MemoryRowDetail,
      };
    });
    const children = entries.map((entry) => entry.child);
    const rows = entries.map((entry) => entry.row);
    return {
      output: [{ type: "text", text: children.map((child) => child.line).join("\n") }],
      structuredOutput: {
        kind: "branch",
        id: span.start,
        n: span.size,
        children,
      },
      details: {
        kind: "memory_zoom",
        mode: "branch",
        span: labelOf(span),
        start: span.start,
        size: span.size,
        rows,
      },
    };
  }

  function search(
    binding: MemoryBinding,
    query: string,
    limit: number,
    before?: number,
  ): ToolExecutionResult<MemorySearchToolDetails> {
    const found = binding.store.search(query, limit + 1, before);
    const hasMore = found.length > limit;
    const hits = hasMore ? found.slice(0, limit) : found;
    if (hits.length === 0) {
      return {
        output: [{ type: "text", text: `No message holds every word of “${query}”.` }],
        structuredOutput: { query, hits: [] },
        details: { kind: "memory_search", query, hits: [] },
      };
    }
    const lines = hits.map(
      (hit) => `${hit.index}+1|${hit.kind} · ${formatTime(hit.at)}|${hit.snippet}`,
    );
    const oldest = hits.at(-1)?.index;
    const nextBefore = hasMore && oldest !== undefined && oldest > 0 ? oldest : undefined;
    if (nextBefore !== undefined) {
      lines.push(`Older hits may remain: search again with before=${nextBefore}.`);
    }
    return {
      output: [{ type: "text", text: lines.join("\n") }],
      structuredOutput: {
        query,
        hits: hits.map((hit) => ({
          id: hit.index,
          kind: hit.kind,
          at: hit.at,
          snippet: hit.snippet,
        })),
        ...(nextBefore === undefined ? {} : { nextBefore }),
      },
      details: {
        kind: "memory_search",
        query,
        hits: hits.map((hit) => ({
          start: hit.index,
          size: 1,
          span: `${hit.index}+1`,
          kind: hit.kind,
          at: hit.at,
          text: hit.snippet,
        })),
        ...(nextBefore === undefined ? {} : { nextBefore }),
      },
    };
  }

  const memory = defineTool({
    name: MEMORY_TOOL,
    description: "Search prior conversation messages or open a memory span or full message.",
    parameters: obj({
      action: StringEnum(["search", "zoom"] as const, {
        description:
          "search finds messages containing every query word (case-insensitive); zoom opens a span or reads a message.",
      }),
      query: opt(
        str({
          minLength: 1,
          description: "Search: words that must all appear, separated by spaces",
        }),
      ),
      before: opt(int({ minimum: 1, description: "Search: only messages before this message id" })),
      limit: opt(
        int({
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
          description: "Search: maximum hits, default 10",
        }),
      ),
      id: opt(int({ minimum: 0, description: "Zoom: the line's first message" })),
      n: opt(
        int({
          minimum: 1,
          description: "Zoom: how many messages the span covers, a power of two (default 1)",
        }),
      ),
    }),
    structuredOutputSchema: union([SEARCH_OUTPUT_SCHEMA, ZOOM_OUTPUT_SCHEMA]),
    replay: "safe",
    async execute(
      args,
      api,
      context,
    ): Promise<ToolExecutionResult<MemorySearchToolDetails | MemoryZoomToolDetails>> {
      const binding = options.resolve(api.conversationId);
      if (binding === undefined) return errorResult("Memory is not attached to this conversation.");
      if (args.action === "search") {
        if (args.query === undefined || args.query.trim() === "")
          return errorResult("query is required when action='search'.");
        await binding.sync?.(context);
        return search(binding, args.query, args.limit ?? SEARCH_LIMIT, args.before);
      }
      if (args.id === undefined) return errorResult("id is required when action='zoom'.");
      await binding.sync?.(context);
      return zoom(binding, args.id, args.n ?? 1);
    },
  });

  return defineExtension({
    name: MEMORY_EXTENSION,
    tools: [memory],
    sections: [
      section("memory", (input) =>
        options.resolve(input.conversationId) === undefined
          ? undefined
          : 'Recover earlier details with memory(action="search") or memory(action="zoom") with id and optional span size n.',
      ),
    ],
    hooks: [
      hook(CompactionTask, {
        async beforeCompact(compaction, api, context) {
          const binding = options.resolve(api.conversationId);
          if (binding === undefined) return undefined;
          await binding.sync?.(context);
          await ingestEntries(
            binding.store,
            (minEntryId, cursor, ctx) =>
              api.entries(
                { ...(minEntryId === undefined ? {} : { minEntryId }), order: "ascending" },
                ENTRY_PAGE,
                cursor,
                ctx,
              ),
            context,
          );
          const previous = parseMemorySpans(compaction.entries[0]);
          const budget = binding.budget().view;
          const view = composeView(binding.store, compaction.firstKept, previous, budget);
          if (view.spans.length === 0 || view.tokens > budget.max * OVERFLOW) return undefined;
          const opening = await binding.opening?.(api, context);
          const snapshot = opening ? `\n<opening>\n${opening}\n</opening>` : "";
          return {
            kind: "summary",
            summary: `<memory>\n${view.lines.join("\n")}${snapshot}\n</memory>\n\n${GUIDE}`,
          };
        },
      }),
    ],
  });
}

const formatTime = (at: number): string =>
  new Date(at).toISOString().slice(0, 16).replace("T", " ");

const errorResult = (message: string) => ({
  output: [{ type: "text" as const, text: message }],
  isError: true,
});
