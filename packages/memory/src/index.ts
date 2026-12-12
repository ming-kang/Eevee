import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  CompactionTask,
  type ConversationId,
  type Cursor,
  type DocumentReader,
  defineExtension,
  defineTool,
  type EntryId,
  type EntryRecord,
  type Extension,
  hook,
  section,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { arr, int, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { ENTRY_PAGE, type EntryPager, ingestEntries } from "./dreamer.ts";
import {
  alignTurnCalls,
  type CallField,
  isTurnLeaf,
  type Leaf,
  type LeafCall,
  type LeafKind,
  leafCalls,
  MEMORY_TOOL,
  type TurnCall,
  turnCalls,
} from "./leaf.ts";
import {
  type MemorySearchMatchOffset,
  type MemorySearchOptions,
  type MemorySearchOrder,
  parseTimeBound,
} from "./search.ts";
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
  alignTurnCalls,
  type CallField,
  isTurnLeaf,
  type Leaf,
  type LeafCall,
  type LeafDraft,
  type LeafKind,
  leafCalls,
  leafOf,
  MEMORY_TOOL,
  proseOf,
  sourceOf,
  type ToolFacts,
  type TurnCall,
  turnCalls,
} from "./leaf.ts";
export {
  type MemorySearchMatch,
  type MemorySearchMatchOffset,
  type MemorySearchOptions,
  type MemorySearchOrder,
  type MemorySearchPage,
  parseTimeBound,
  queryTerms,
  type SearchHit,
  type ZoomHint,
} from "./search.ts";
export {
  canMerge,
  covers,
  endOf,
  fourWayChildren,
  fourWayParentOf,
  isLeftHalf,
  isSummarySpan,
  isVirtualSpan,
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
  type LeafStorage,
  type LeafStorageFactory,
  type LeafStorageInput,
  MemoryBucketDoc,
  type MemoryBucketState,
  MemoryMetaDoc,
  type MemoryMetaState,
  MemoryStore,
  type NodeUsage,
  PreTurnMemoryUsageDoc,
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
  readable?(): Promise<void>;
  sync?(context: Context): Promise<void>;
  history?: EntryPager;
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

export type MemoryCallSummary = {
  readonly call: number;
  readonly tool: string;
  readonly arguments: string;
  readonly argumentsChars?: number;
  readonly status?: "done" | "failed" | "unknown";
  readonly exitCode?: number;
  readonly outputChars: number;
  readonly diagnosticsChars?: number;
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
      readonly offset: number;
      readonly length: number;
      readonly total: number;
      readonly nextOffset?: number;
      readonly call?: number;
      readonly field?: CallField;
      readonly calls?: MemoryCallSummary[];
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

export type MemorySearchHitDetail = MemoryRowDetail & {
  readonly matches: MemorySearchMatchOffset[];
};

export type MemorySearchToolDetails = {
  readonly kind: "memory_search";
  readonly query: string;
  readonly order: MemorySearchOrder;
  readonly hits: MemorySearchHitDetail[];
  readonly more?: true;
  readonly snapshot?: number;
  readonly nextOffset?: number;
  readonly nextBefore?: number;
};

type ZoomRequest = {
  readonly id: number;
  readonly size: number;
  readonly depth: number;
  readonly context: number;
  readonly offset?: number;
  readonly length?: number;
  readonly call?: number;
  readonly field?: CallField;
};

const ARGUMENTS_PREVIEW_TOKENS = 40;

function callSummary(
  call: number,
  leafCall: LeafCall,
  recorded: TurnCall | null | undefined,
): MemoryCallSummary {
  const args = oneLine(leafCall.arguments ?? "");
  const preview = fitTokens(args, ARGUMENTS_PREVIEW_TOKENS);
  const result = recorded?.result;
  const details = result?.details;
  const exitCode =
    details !== null && typeof details === "object" && !Array.isArray(details)
      ? (details as Record<string, unknown>).exitCode
      : undefined;
  return {
    call,
    tool: leafCall.tool,
    arguments: preview,
    ...(preview === args ? {} : { argumentsChars: leafCall.arguments?.length ?? 0 }),
    ...(recorded === undefined
      ? {}
      : { status: result === undefined ? "unknown" : result.isError ? "failed" : "done" }),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    outputChars: leafCall.output?.length ?? 0,
    ...(leafCall.diagnostics === undefined
      ? {}
      : { diagnosticsChars: leafCall.diagnostics.length }),
  };
}

function statusNote(summary: MemoryCallSummary | undefined): string {
  if (summary?.status === undefined) return "";
  const status = summary.status === "unknown" ? "result unknown" : summary.status;
  return ` → ${status}${summary.exitCode === undefined ? "" : ` (exit ${summary.exitCode})`}`;
}

function callLine(summary: MemoryCallSummary): string {
  const sizes = [
    `output ${summary.outputChars} chars`,
    ...(summary.diagnosticsChars === undefined
      ? []
      : [`diagnostics ${summary.diagnosticsChars} chars`]),
    ...(summary.argumentsChars === undefined ? [] : [`arguments ${summary.argumentsChars} chars`]),
  ];
  return `${summary.call}. ${summary.tool} ${summary.arguments}${statusNote(summary)} · ${sizes.join(" · ")}`;
}

async function readTurnEntries(
  history: EntryPager,
  leaf: Leaf,
  context: Context,
): Promise<EntryRecord[]> {
  const last = Math.max(leaf.entry, ...(leaf.results ?? []));
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await history(leaf.entry as EntryId, cursor, context);
    for (const entry of page.items) {
      if (entry.id > last) return entries;
      entries.push(entry);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return entries;
}

const SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const MAX_ZOOM_DEPTH = 3;
const MAX_ZOOM_CONTEXT = 3;
export const MAX_ZOOM_TEXT_CHARS = 8_000;

export const MEMORY_GUIDE = `Your memory of this conversation is a binary tree of one-line summaries. Once the context grows long, its older part is replaced by <memory>: lines covering every message before the ones you still see, oldest first. Recent lines cover one message each; older lines cover more.

  id+n|text   the n messages from message id on, summarized

- memory(action="search", query, order?, kind?, since?, until?, match?, before?, snapshot?, offset?, limit?) searches past messages. order="relevance" (default) ranks best hits first; page it by passing back the result's snapshot with offset=nextOffset. order="recent" pages newest-first with before. Defaults to match="all"; use match="any" only to widen a narrow query. Hits carry match offsets into the raw message text.
- memory(action="zoom", id, n?, depth?, context?, offset?, length?, call?, field?) opens line id+n down depth levels (default 1, max 3); omit n (or pass n=1) to read message id, optionally with context neighboring messages (default 0, max 3). A leaf is bounded to length chars from offset (default 8000); page long messages with offset/nextOffset. An assistant turn opens as its own words and a numbered list of its tool calls with their status; read one call with call=<number> and field="output" (default), "arguments" or "diagnostics", paged the same way. A search hit inside a tool call names the zoom that opens it.

Treat summaries and search snippets as leads, not proof. Before you act on, guess at, or ask about something from the past, search for exact names, paths, numbers, or errors, then zoom only the strongest hits to verify the raw message. A newer mention is not automatically the truth: it may be a question, a quote, or your own search wording echoed back, so weigh kind, time and context, and prefer an explicit later correction over earlier statements. Summaries keep little of tool output, so state in your replies what you learned that will matter later.`;

const LEAF_KIND_SCHEMA = union([lit("user"), lit("assistant"), lit("tool")]);

const NEIGHBOR_SCHEMA = arr(
  obj({
    id: int({ minimum: 0 }),
    kind: LEAF_KIND_SCHEMA,
    at: num(),
    preview: str(),
  }),
);

const MATCH_OFFSET_SCHEMA = obj({
  term: str(),
  entry: opt(int()),
  field: opt(str()),
  fieldOffset: opt(int({ minimum: 0 })),
  tool: opt(str()),
  call: opt(int({ minimum: 1 })),
  offset: int({ minimum: 0 }),
  length: int({ minimum: 1 }),
});

const CALL_FIELD_SCHEMA = union([lit("arguments"), lit("output"), lit("diagnostics")]);

const CALL_SUMMARY_SCHEMA = obj({
  call: int({ minimum: 1 }),
  tool: str(),
  arguments: str(),
  argumentsChars: opt(int({ minimum: 0 })),
  status: opt(union([lit("done"), lit("failed"), lit("unknown")])),
  exitCode: opt(int()),
  outputChars: int({ minimum: 0 }),
  diagnosticsChars: opt(int({ minimum: 0 })),
});

const ZOOM_OUTPUT_SCHEMA = union([
  obj({
    kind: lit("leaf"),
    id: int({ minimum: 0 }),
    n: lit(1),
    leafKind: LEAF_KIND_SCHEMA,
    at: num(),
    text: str(),
    offset: int({ minimum: 0 }),
    length: int({ minimum: 0, maximum: MAX_ZOOM_TEXT_CHARS }),
    total: int({ minimum: 0 }),
    nextOffset: opt(int({ minimum: 1 })),
    call: opt(int({ minimum: 1 })),
    field: opt(CALL_FIELD_SCHEMA),
    calls: opt(arr(CALL_SUMMARY_SCHEMA)),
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
  order: union([lit("relevance"), lit("recent")]),
  hits: arr(
    obj({
      id: int({ minimum: 0 }),
      kind: LEAF_KIND_SCHEMA,
      at: num(),
      snippet: str(),
      matches: arr(MATCH_OFFSET_SCHEMA),
    }),
  ),
  more: opt(lit(true)),
  snapshot: opt(int({ minimum: 0 })),
  nextOffset: opt(int({ minimum: 1 })),
  nextBefore: opt(int({ minimum: 1 })),
});

const TIME_BOUND_SCHEMA = (description: string) => opt(str({ minLength: 1, description }));

export function createMemoryExtension(options: MemoryExtensionOptions): Extension {
  function zoom(
    binding: MemoryBinding,
    request: ZoomRequest,
    turn: readonly (TurnCall | undefined)[] | undefined,
  ): ToolExecutionResult<MemoryZoomToolDetails> {
    const { id, size, depth, context, offset, length, call, field } = request;
    const span = spanAt(id, size);
    if (span === undefined) {
      return errorResult(
        `${id}+${size} is not a line: n is a power of two and id a multiple of n.`,
      );
    }
    if (span.size !== 1 && (offset !== undefined || length !== undefined)) {
      return errorResult("offset and length only apply to a leaf zoom (n=1).");
    }
    if (span.size !== 1 && call !== undefined) {
      return errorResult("call only applies to a leaf zoom (n=1).");
    }
    if (field !== undefined && call === undefined) {
      return errorResult("field needs call, the number of the tool call to open.");
    }
    const from = offset ?? 0;
    const sizeLimit = length ?? MAX_ZOOM_TEXT_CHARS;
    if (
      !Number.isInteger(from) ||
      from < 0 ||
      !Number.isInteger(sizeLimit) ||
      sizeLimit < 1 ||
      sizeLimit > MAX_ZOOM_TEXT_CHARS
    ) {
      return errorResult(
        `offset must be a non-negative integer and length between 1 and ${MAX_ZOOM_TEXT_CHARS}.`,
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
      const calls = isTurnLeaf(leaf) ? leafCalls(leaf) : [];
      if (call !== undefined && call > calls.length) {
        return errorResult(
          calls.length === 0
            ? `Message ${span.start} made no tool calls.`
            : `Message ${span.start} made ${calls.length} tool calls; call is 1 to ${calls.length}.`,
        );
      }
      const opened = call === undefined ? undefined : calls[call - 1];
      const openedField = field ?? "output";
      const body =
        opened !== undefined
          ? (opened[openedField] ?? "")
          : isTurnLeaf(leaf)
            ? (leaf.prose ?? "")
            : leaf.text;
      const subject =
        opened === undefined
          ? `message ${span.start}`
          : `the ${openedField} of call ${call} in message ${span.start}`;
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
      const total = body.length;
      if (from > 0 && from >= total) {
        return errorResult(
          `offset ${from} is beyond ${subject}, which is ${total} characters long.`,
        );
      }
      const slice = body.slice(from, from + sizeLimit);
      const end = from + slice.length;
      const nextOffset = end < total ? end : undefined;
      const again = opened === undefined ? "" : `call=${call} field=${openedField} `;
      const range =
        from > 0 || nextOffset !== undefined
          ? ` (chars ${from}..${end} of ${total}${nextOffset === undefined ? "" : `; zoom again with ${again}offset=${nextOffset} for more`})`
          : "";
      const summaries = calls.map((leafCall, index) =>
        callSummary(index + 1, leafCall, turn === undefined ? undefined : (turn[index] ?? null)),
      );
      const heading =
        opened === undefined
          ? `${span.start}+1|${leaf.kind} · ${formatTime(leaf.at)}${range}`
          : `${span.start}+1|${leaf.kind} · ${formatTime(leaf.at)} · call ${call} ${opened.tool} ${openedField}${statusNote(summaries[(call ?? 1) - 1])}${range}`;
      const callList =
        opened !== undefined || summaries.length === 0
          ? []
          : [
              "calls:",
              ...summaries.map(callLine),
              'Open one with call=<number> and field="output" (default), "arguments" or "diagnostics"; page it with offset.',
            ];
      const target = [heading, ...(slice === "" ? [] : [slice]), ...callList].join("\n");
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
      const shape = {
        ...(opened === undefined ? {} : { call: call as number, field: openedField }),
        ...(opened !== undefined || summaries.length === 0 ? {} : { calls: summaries }),
      };
      return {
        output: [{ type: "text", text: blocks.join("\n\n") }],
        structuredOutput: {
          kind: "leaf",
          id: span.start,
          n: 1,
          leafKind: leaf.kind,
          at: leaf.at,
          text: slice,
          offset: from,
          length: slice.length,
          total,
          ...(nextOffset === undefined ? {} : { nextOffset }),
          ...shape,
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
          text: slice,
          offset: from,
          length: slice.length,
          total,
          ...(nextOffset === undefined ? {} : { nextOffset }),
          ...shape,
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
        structuredOutput: { query, order: page.order, hits: [] },
        details: { kind: "memory_search", query, order: page.order, hits: [] },
      };
    }
    const lines = hits.map((hit) => {
      const line = `${hit.index}+1|${hit.kind} · ${formatTime(hit.at)}|${hit.snippet}`;
      if (!hit.zoom) return line;
      const { call, field, offset, length } = hit.zoom;
      const opened = call === undefined ? "" : ` call=${call} field=${field ?? "output"}`;
      return `${line}\n  zoom id=${hit.index}${opened} offset=${offset} length=${length}`;
    });
    const { nextBefore } = page;
    const more = page.ranked && page.more;
    const snapshot = page.snapshot ?? hits[0]?.snapshot;
    const nextOffset = page.nextOffset ?? (request.offset ?? 0) + hits.length;
    if (nextBefore !== undefined) {
      lines.push(`Older hits may remain: search again with before=${nextBefore}.`);
    } else if (more) {
      lines.push(
        `More hits may remain: narrow the query, raise limit, or search again with order="relevance", snapshot=${snapshot}, offset=${nextOffset}.`,
      );
    }
    return {
      output: [{ type: "text", text: lines.join("\n") }],
      structuredOutput: {
        query,
        order: page.order,
        hits: hits.map((hit) => ({
          id: hit.index,
          kind: hit.kind,
          at: hit.at,
          snippet: hit.snippet,
          matches: hit.matches,
        })),
        ...(more ? { more: true as const } : {}),
        ...(more && snapshot !== undefined ? { snapshot } : {}),
        ...(more ? { nextOffset } : {}),
        ...(nextBefore === undefined ? {} : { nextBefore }),
      },
      details: {
        kind: "memory_search",
        query,
        order: page.order,
        hits: hits.map((hit) => ({
          start: hit.index,
          size: 1,
          span: `${hit.index}+1`,
          kind: hit.kind,
          at: hit.at,
          text: hit.snippet,
          matches: hit.matches,
        })),
        ...(more ? { more: true as const } : {}),
        ...(more && snapshot !== undefined ? { snapshot } : {}),
        ...(more ? { nextOffset } : {}),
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
      order: opt(
        StringEnum(["relevance", "recent"] as const, {
          description:
            "Search: relevance (default) ranks best hits first; recent pages newest-first",
        }),
      ),
      tool: opt(
        str({
          minLength: 1,
          description: "Search only fields of this tool, including calls inside an assistant turn",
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
          description:
            "Search recent: page newest-first through messages before this message id; with order=relevance, only messages before this id are considered",
        }),
      ),
      snapshot: opt(
        int({
          minimum: 0,
          description:
            "Search relevance paging: corpus size captured on the first page; pass back with offset",
        }),
      ),
      offset: opt(
        int({
          minimum: 0,
          description:
            "Search relevance paging: skip this many ranked hits within snapshot (default 0); Zoom leaf: character offset into the message, the turn's own words, or the opened call's field (default 0)",
        }),
      ),
      length: opt(
        int({
          minimum: 1,
          maximum: MAX_ZOOM_TEXT_CHARS,
          description: `Zoom leaf (n=1): maximum characters to return from offset (default ${MAX_ZOOM_TEXT_CHARS})`,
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
      call: opt(
        int({
          minimum: 1,
          description: "Zoom an assistant turn (n=1): open its tool call with this number",
        }),
      ),
      field: opt(
        StringEnum(["output", "arguments", "diagnostics"] as const, {
          description: "Zoom with call: which part of the call to read (default output)",
        }),
      ),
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
        await binding.readable?.();
        return search(binding, {
          query: args.query,
          limit: args.limit ?? SEARCH_LIMIT,
          ...(args.order === undefined ? {} : { order: args.order }),
          ...(args.before === undefined ? {} : { before: args.before }),
          ...(args.snapshot === undefined ? {} : { snapshot: args.snapshot }),
          ...(args.offset === undefined ? {} : { offset: args.offset }),
          ...(args.kind === undefined ? {} : { kind: args.kind }),
          ...(args.tool === undefined ? {} : { tool: args.tool }),
          ...(since === undefined ? {} : { since }),
          ...(until === undefined ? {} : { until }),
          ...(args.match === undefined ? {} : { match: args.match }),
        });
      }
      if (args.id === undefined) return errorResult("id is required when action='zoom'.");
      await binding.readable?.();
      const size = args.n ?? 1;
      const target = size === 1 ? binding.store.leaf(args.id) : undefined;
      const turn =
        target !== undefined && isTurnLeaf(target) && binding.history !== undefined
          ? alignTurnCalls(
              leafCalls(target),
              turnCalls(target, await readTurnEntries(binding.history, target, context)),
            )
          : undefined;
      return zoom(
        binding,
        {
          id: args.id,
          size,
          depth: args.depth ?? 1,
          context: args.context ?? 0,
          ...(args.offset === undefined ? {} : { offset: args.offset }),
          ...(args.length === undefined ? {} : { length: args.length }),
          ...(args.call === undefined ? {} : { call: args.call }),
          ...(args.field === undefined ? {} : { field: args.field }),
        },
        turn,
      );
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
          if (binding.sync !== undefined) {
            await binding.sync(context);
          } else {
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
          }
          const previous = binding.store.activeSpans(compaction.entries[0]);
          const budget = binding.budget().view;
          const view = composeView(binding.store, compaction.firstKept, previous, budget);
          const fallbackReason = view.spans.length === 0 ? "empty" : undefined;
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
