import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { MemoryForest } from "./forest.ts";
import {
  formatSearchResult,
  formatZoomResult,
  MemoryQueryError,
  type MemorySearchResult,
  type MemoryZoomResult,
  SEARCH_MAX_LIMIT,
  searchMemory,
  ZOOM_MAX_AROUND,
  zoomMemory,
} from "./query.ts";
import { MEMORY_SOURCES, type MemoryLeaf, type MemoryLeafStore } from "./types.ts";

export const MEMORY_TOOL = "memory";

export interface MemoryAccess {
  sync(context: Context): Promise<void>;
  readonly store: MemoryLeafStore;
  readonly forest: MemoryForest;
  pendingBefore(firstKept: number): MemoryLeaf | undefined;
  opening?(context: Context): Promise<string | undefined>;
  onError?(error: unknown): void;
}

export type MemoryToolDetails =
  | { readonly kind: "memory"; readonly action: "search"; readonly result: MemorySearchResult }
  | { readonly kind: "memory"; readonly action: "zoom"; readonly result: MemoryZoomResult };

const MemoryParameters = obj({
  action: StringEnum(["search", "zoom"] as const, {
    description:
      "search lists past leaves (user messages, your replies, Inbox answers, Worker reports) newest first; zoom opens one leaf or a span of the memory forest.",
  }),
  query: opt(
    str({
      description:
        "Search: space-separated literal words, case-insensitive; every word must appear in the same leaf. Omit to list by the other filters.",
    }),
  ),
  sources: opt(
    arr(StringEnum(MEMORY_SOURCES), {
      description: "Search: only these leaf sources",
    }),
  ),
  ticketId: opt(
    str({
      description:
        "Search: only leaves tied to this Ticket ID (its reports, Inbox exchanges, and messages naming it)",
    }),
  ),
  since: opt(
    str({ description: "Search: on or after this YYYY-MM-DD local date or ISO-8601 time" }),
  ),
  until: opt(
    str({ description: "Search: on or before this YYYY-MM-DD local date or ISO-8601 time" }),
  ),
  order: opt(StringEnum(["newest", "oldest"] as const, { description: "Search: default newest" })),
  limit: opt(
    int({ minimum: 1, maximum: SEARCH_MAX_LIMIT, description: "Search: maximum hits, default 20" }),
  ),
  cursor: opt(
    int({ minimum: 0, description: "Search: leaf ID from a previous page's More hits line" }),
  ),
  span: opt(
    str({
      description:
        "Zoom: a leaf ID such as 15 or an aligned span such as 8+2 from a memory line or search hit",
    }),
  ),
  around: opt(
    int({
      minimum: 0,
      maximum: ZOOM_MAX_AROUND,
      description: "Zoom one leaf: also preview this many neighboring leaves on each side",
    }),
  ),
  offset: opt(
    int({ minimum: 0, description: "Zoom one leaf: continue a long leaf from this offset" }),
  ),
});

const errorResult = (message: string) => ({
  output: [{ type: "text" as const, text: message }],
  isError: true,
});

export function createMemoryTool(resolve: (conversationId: number) => MemoryAccess | undefined) {
  return defineTool({
    name: MEMORY_TOOL,
    description:
      "Recover what was said earlier in this project: search verbatim user messages, your replies, Inbox answers, and Worker reports as delivered, or zoom into a leaf or span of the memory forest. Tool calls and file contents are not recorded.",
    parameters: MemoryParameters,
    replay: "safe",
    async execute(args, api, context): Promise<ToolExecutionResult<MemoryToolDetails>> {
      const access = resolve(api.conversationId);
      if (access === undefined) return errorResult("Memory is not available in this conversation.");
      try {
        await access.sync(context);
        if (args.action === "search") {
          const result = searchMemory(access.store, {
            ...(args.query === undefined ? {} : { query: args.query }),
            ...(args.sources === undefined ? {} : { sources: args.sources }),
            ...(args.ticketId === undefined ? {} : { ticketId: args.ticketId }),
            ...(args.since === undefined ? {} : { since: args.since }),
            ...(args.until === undefined ? {} : { until: args.until }),
            ...(args.order === undefined ? {} : { order: args.order }),
            ...(args.limit === undefined ? {} : { limit: args.limit }),
            ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
          });
          return {
            output: [{ type: "text", text: formatSearchResult(result) }],
            details: { kind: "memory", action: "search", result },
          };
        }
        if (args.span === undefined) return errorResult("span is required when action='zoom'.");
        const result = zoomMemory(access.store, access.forest, {
          span: args.span,
          ...(args.around === undefined ? {} : { around: args.around }),
          ...(args.offset === undefined ? {} : { offset: args.offset }),
        });
        return {
          output: [{ type: "text", text: formatZoomResult(result) }],
          details: { kind: "memory", action: "zoom", result },
        };
      } catch (error) {
        if (error instanceof MemoryQueryError) return errorResult(error.message);
        throw error;
      }
    },
  });
}

export const MEMORY_TOOL_GUIDELINES = [
  "Use memory to recover past discussion verbatim: decisions, reasons, rejections, constraints, corrections, and Worker reports as they arrived. After a search hit on an old decision, zoom it with around to check the surrounding context and any later correction before relying on it.",
  "Memory holds history, not current state: check Tickets, the Inbox, Notes, and workspace files for what is true now.",
];
