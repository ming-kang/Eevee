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
import { type Leaf, type LeafKind, MEMORY_TOOL } from "./leaf.ts";
import { type MemorySearchOptions, parseTimeBound } from "./search.ts";
import { endOf, labelOf, type Span, spanAt, splitSpan } from "./span.ts";
import type { MemoryStore } from "./store.ts";
import { fitTokens, oneLine } from "./text.ts";
import {
  composeView,
  LINE_TOKENS,
  lineOf,
  PENDING_LINE,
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
  type MemorySearchMatch,
  type MemorySearchOptions,
  type MemorySearchPage,
  parseTimeBound,
  queryTerms,
  type SearchHit,
  subwordsOf,
} from "./search.ts";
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
  type ActiveView,
  accumulateUsage,
  addUsage,
  CURRENT_EXTRACTOR_VERSION,
  MemoryBucketDoc,
  type MemoryBucketState,
  MemoryMetaDoc,
  type MemoryMetaState,
  MemoryStore,
  type NodeUsage,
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
  freeLeafLine,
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
      readonly before?: MemoryRowDetail[];
      readonly after?: MemoryRowDetail[];
    }
  | {
      readonly kind: "memory_zoom";
      readonly mode: "branch";
      readonly span: string;
      readonly start: number;
      readonly size: number;
      readonly depth?: number;
      readonly rows: MemoryRowDetail[];
    };

export type MemorySearchToolDetails = {
  readonly kind: "memory_search";
  readonly query: string;
  readonly hits: MemoryRowDetail[];
  readonly more?: true;
  readonly nextBefore?: number;
};

const SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MAX_ZOOM_DEPTH = 3;
const MAX_ZOOM_CONTEXT = 3;
const OVERFLOW = 2;

export const MEMORY_GUIDE = `Your memory of this conversation is a binary tree of one-line summaries. Once the context grows long, its older part is replaced by <memory>: lines covering every message before the ones you still see, oldest first. Recent lines cover one message each; older lines cover more.

  id+n|text   the n messages from message id on, summarized

- memory(action="search", query, kind?, since?, until?, match?, before?, limit?) searches past messages and ranks best hits first (or pass before to page newest-first). Defaults to match="all"; use match="any" only to widen a narrow query.
- memory(action="zoom", id, n?, depth?, context?) opens line id+n down depth levels (default 1, max 3); omit n (or pass n=1) to read message id whole, optionally with context neighboring messages (default 0, max 3).

Treat summaries and search snippets as leads, not proof. Before you act on, guess at, or ask about something from the past, search for exact names, paths, numbers, or errors, then zoom only the strongest hits to verify the raw message. The newest mention of a thing is the truth. Summaries keep little of tool output, so state in your replies what you learned that will matter later.`;

const LEAF_KIND_SCHEMA = union([lit("user"), lit("assistant"), lit("tool")]);

const NEIGHBOR_SCHEMA = arr(
  obj({
    id: int({ minimum: 0 }),
    kind: LEAF_KIND_SCHEMA,
    at: num(),
    preview: str(),
  }),
);

const ZOOM_OUTPUT_SCHEMA = union([
  obj({
    kind: lit("leaf"),
    id: int({ minimum: 0 }),
    n: lit(1),
    leafKind: LEAF_KIND_SCHEMA,
    at: num(),
    text: str(),
    before: opt(NEIGHBOR_SCHEMA),
    after: opt(NEIGHBOR_SCHEMA),
  }),
  obj({
    kind: lit("branch"),
    id: int({ minimum: 0 }),
    n: int({ minimum: 2 }),
    depth: opt(int({ minimum: 2, maximum: MAX_ZOOM_DEPTH })),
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
  more: opt(lit(true)),
  nextBefore: opt(int({ minimum: 1 })),
});

const TIME_BOUND_SCHEMA = (description: string) => opt(str({ minLength: 1, description }));

export function createMemoryExtension(options: MemoryExtensionOptions): Extension {
  function zoom(
    binding: MemoryBinding,
    id: number,
    size: number,
    depth: number,
    context: number,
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
      const neighbors = (from: number, to: number) => {
        const found: Leaf[] = [];
        for (let at = Math.max(0, from); at <= Math.min(count - 1, to); at++) {
          const neighbor = binding.store.leaf(at);
          if (neighbor !== undefined) found.push(neighbor);
        }
        return found;
      };
      const before = context > 0 ? neighbors(span.start - context, span.start - 1) : [];
      const after = context > 0 ? neighbors(span.start + 1, span.start + context) : [];
      const target = `${span.start}+1|${leaf.kind} · ${formatTime(leaf.at)}\n${leaf.text}`;
      const neighborLine = (neighbor: Leaf) =>
        `${neighbor.index}+1|${neighbor.kind} · ${formatTime(neighbor.at)}|${previewOf(neighbor)}`;
      const blocks = [
        ...(before.length === 0 ? [] : [before.map(neighborLine).join("\n")]),
        target,
        ...(after.length === 0 ? [] : [after.map(neighborLine).join("\n")]),
      ];
      const neighborOutput = (neighbor: Leaf) => ({
        id: neighbor.index,
        kind: neighbor.kind,
        at: neighbor.at,
        preview: previewOf(neighbor),
      });
      const neighborRow = (neighbor: Leaf): MemoryRowDetail => ({
        start: neighbor.index,
        size: 1,
        span: `${neighbor.index}+1`,
        kind: neighbor.kind,
        at: neighbor.at,
        text: previewOf(neighbor),
      });
      return {
        output: [{ type: "text", text: blocks.join("\n\n") }],
        structuredOutput: {
          kind: "leaf",
          id: span.start,
          n: 1,
          leafKind: leaf.kind,
          at: leaf.at,
          text: leaf.text,
          ...(before.length === 0 ? {} : { before: before.map(neighborOutput) }),
          ...(after.length === 0 ? {} : { after: after.map(neighborOutput) }),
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
          ...(before.length === 0 ? {} : { before: before.map(neighborRow) }),
          ...(after.length === 0 ? {} : { after: after.map(neighborRow) }),
        },
      };
    }
    const levels = Math.min(depth, Math.log2(span.size));
    let spans: Span[] = [span];
    for (let level = 0; level < levels; level++) spans = spans.flatMap(splitSpan);
    const entries = spans.map((child) => {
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
        ...(levels > 1 ? { depth: levels } : {}),
        children,
      },
      details: {
        kind: "memory_zoom",
        mode: "branch",
        span: labelOf(span),
        start: span.start,
        size: span.size,
        ...(levels > 1 ? { depth: levels } : {}),
        rows,
      },
    };
  }

  function search(
    binding: MemoryBinding,
    request: MemorySearchOptions,
  ): ToolExecutionResult<MemorySearchToolDetails> {
    const { query } = request;
    const page = binding.store.searchPage(request);
    const { hits } = page;
    if (hits.length === 0) {
      const scope = request.match === "any" ? "any word" : "every word";
      return {
        output: [{ type: "text", text: `No message holds ${scope} of “${query}”.` }],
        structuredOutput: { query, hits: [] },
        details: { kind: "memory_search", query, hits: [] },
      };
    }
    const lines = hits.map(
      (hit) => `${hit.index}+1|${hit.kind} · ${formatTime(hit.at)}|${hit.snippet}`,
    );
    const { nextBefore } = page;
    if (nextBefore !== undefined) {
      lines.push(`Older hits may remain: search again with before=${nextBefore}.`);
    } else if (page.ranked && page.more) {
      lines.push(
        `More hits may remain: narrow the query, raise limit, or page newest-first with before=${binding.store.leafCount()}.`,
      );
    }
    const more = page.ranked && page.more;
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
        ...(more ? { more: true as const } : {}),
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
        ...(more ? { more: true as const } : {}),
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
          "search ranks past messages matching the query (case-insensitive); zoom opens a span or reads a message.",
      }),
      query: opt(
        str({
          minLength: 1,
          description:
            "Search: words, names, paths or Chinese fragments separated by spaces; each is matched as a substring",
        }),
      ),
      kind: opt(
        StringEnum(["user", "assistant", "tool"] as const, {
          description: "Search: only messages of this kind",
        }),
      ),
      since: TIME_BOUND_SCHEMA(
        "Search: only messages at or after this time, an ISO date or datetime (UTC) or epoch ms digits",
      ),
      until: TIME_BOUND_SCHEMA(
        "Search: only messages at or before this time, an ISO date (whole day) or datetime (UTC) or epoch ms digits",
      ),
      match: opt(
        StringEnum(["all", "any"] as const, {
          description: "Search: all requires every word (default); any requires at least one",
        }),
      ),
      before: opt(
        int({
          minimum: 1,
          description: "Search: page newest-first through messages before this message id",
        }),
      ),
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
      depth: opt(
        int({
          minimum: 1,
          maximum: MAX_ZOOM_DEPTH,
          description: "Zoom: levels to open below the span (default 1)",
        }),
      ),
      context: opt(
        int({
          minimum: 0,
          maximum: MAX_ZOOM_CONTEXT,
          description: "Zoom with n=1: neighboring messages to show on each side (default 0)",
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
        const since = args.since === undefined ? undefined : parseTimeBound(args.since, "since");
        if (args.since !== undefined && since === undefined)
          return errorResult(`since “${args.since}” is not an ISO date, datetime or epoch ms.`);
        const until = args.until === undefined ? undefined : parseTimeBound(args.until, "until");
        if (args.until !== undefined && until === undefined)
          return errorResult(`until “${args.until}” is not an ISO date, datetime or epoch ms.`);
        if (since !== undefined && until !== undefined && since > until)
          return errorResult("since must not be later than until.");
        await binding.sync?.(context);
        return search(binding, {
          query: args.query,
          limit: args.limit ?? SEARCH_LIMIT,
          ...(args.before === undefined ? {} : { before: args.before }),
          ...(args.kind === undefined ? {} : { kind: args.kind }),
          ...(since === undefined ? {} : { since }),
          ...(until === undefined ? {} : { until }),
          ...(args.match === undefined ? {} : { match: args.match }),
        });
      }
      if (args.id === undefined) return errorResult("id is required when action='zoom'.");
      await binding.sync?.(context);
      return zoom(binding, args.id, args.n ?? 1, args.depth ?? 1, args.context ?? 0);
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
          const previous = binding.store.activeSpans(compaction.entries[0]);
          const budget = binding.budget().view;
          const view = composeView(binding.store, compaction.firstKept, previous, budget);
          const fallbackReason =
            view.spans.length === 0
              ? "empty"
              : view.tokens > budget.max * OVERFLOW
                ? "overflow"
                : undefined;
          await binding.store.prepareView(
            api.taskId,
            compaction.firstKept,
            fallbackReason === undefined ? view.spans : [],
            budget,
            fallbackReason,
            context,
          );
          if (fallbackReason !== undefined) return undefined;
          const opening = await binding.opening?.(api, context);
          const snapshot = opening ? `\n<opening>\n${opening}\n</opening>` : "";
          return {
            kind: "summary",
            summary: `<memory>\n${view.lines.join("\n")}${snapshot}\n</memory>\n\n${MEMORY_GUIDE}`,
          };
        },
      }),
    ],
  });
}

const previewOf = (leaf: Leaf): string => fitTokens(oneLine(leaf.text), LINE_TOKENS);

const formatTime = (at: number): string =>
  new Date(at).toISOString().slice(0, 16).replace("T", " ");

const errorResult = (message: string) => ({
  output: [{ type: "text" as const, text: message }],
  isError: true,
});
