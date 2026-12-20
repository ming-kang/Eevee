import { StringEnum } from "@earendil-works/pi-ai";
import {
  type Conversation,
  defineExtension,
  defineTool,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { toolErrorResult } from "../extensions/tool-result.ts";
import { ROUTER_MEMORY_EXTENSION } from "../roles.ts";
import { browseHistory, dateRange, listExchanges } from "./browse.ts";
import { syncEvents } from "./projection.ts";
import { eventText, MEMORY_SOURCES, type MemoryIndex } from "./records.ts";

export type MemoryAccess = () => { root: Conversation; index: MemoryIndex };

const PAGE_CHARS = 16_000;

function readRange(index: MemoryIndex, range: string, around: number, offset: number): string {
  const match = /^(\d+)(?:\.\.(\d+))?$/.exec(range.trim());
  if (!match) throw new Error("Provide an event number or an inclusive range like 40..51.");
  const first = Number(match[1]);
  const last = Number(match[2] ?? first);
  const count = index.position().count;
  if (last < first || last >= count) throw new Error("No such event range.");
  const start = Math.max(0, first - around);
  const end = Math.min(count, last + 1 + around);
  const lines: string[] = [];
  let remaining = PAGE_CHARS;
  for (const event of index.read(start, Math.min(end, start + 64))) {
    const text = eventText(event).slice(event.id === start ? offset : 0);
    if (text.length > remaining) {
      if (lines.length)
        return `${lines.join("\n\n")}\n[Continue with range=${event.id}..${end - 1}]`;
      return `${text.slice(0, remaining)}\n[Continue with range=${event.id}..${end - 1} offset=${offset + remaining}]`;
    }
    lines.push(text);
    remaining -= text.length + 2;
  }
  if (start + lines.length < end)
    lines.push(`[Continue with range=${start + lines.length}..${end - 1}]`);
  return lines.join("\n\n");
}

function memoryTool(resolve: MemoryAccess) {
  let pending = Promise.resolve();
  return withToolPromptMeta(
    defineTool({
      name: "memory",
      description:
        "Browse past exchanges by local date, search across dates, or read the original by event number. Listings are excerpts: read the original before relying on a past decision or exact wording. Live Tickets and questions show current state.",
      parameters: obj({
        action: StringEnum(["browse", "search", "read"] as const, {
          description: "Browse the calendar, search newest first, or read original exchanges",
        }),
        date: opt(
          str({
            description:
              "browse: omit for years, YYYY for months, YYYY-MM for days, YYYY-MM-DD for exchanges oldest first",
          }),
        ),
        query: opt(
          str({ minLength: 1, description: "search: literal text; omit to list recent exchanges" }),
        ),
        source: opt(
          StringEnum(MEMORY_SOURCES, {
            description: "browse/search: filter by speaker or exchange type",
          }),
        ),
        ticketId: opt(str({ description: "browse/search: restrict to one Ticket" })),
        from: opt(str({ description: "search: first date, YYYY-MM-DD" })),
        to: opt(str({ description: "search: last date, YYYY-MM-DD" })),
        limit: opt(
          int({
            minimum: 1,
            maximum: 30,
            description: "day/search: maximum exchanges (default 10)",
          }),
        ),
        cursor: opt(
          int({
            minimum: 0,
            description: "day/search: resume with the cursor returned by the previous page",
          }),
        ),
        range: opt(str({ description: "read: event number or inclusive range such as 40..51" })),
        around: opt(
          int({ minimum: 0, maximum: 20, description: "read: include nearby events on each side" }),
        ),
        offset: opt(
          int({
            minimum: 0,
            description: "read: character offset for a long event, from a continuation",
          }),
        ),
      }),
      execute: async (args, api, context) => {
        if (api.conversationId !== ROOT_CONVERSATION_ID)
          return toolErrorResult("Memory is unavailable.");
        try {
          const { root, index } = resolve();
          const sync = () => syncEvents(root, index, context);
          pending = pending.then(sync, sync);
          await pending;
          if (args.action === "read") {
            const text = readRange(index, args.range ?? "", args.around ?? 0, args.offset ?? 0);
            return { output: [{ type: "text", text }] };
          }
          const options = {
            source: args.source,
            ticketId: args.ticketId,
            limit: args.limit ?? 10,
            cursor: args.cursor,
          };
          const text =
            args.action === "browse"
              ? browseHistory(index, args.date, options)
              : listExchanges(index, {
                  ...options,
                  ...dateRange(args.from, args.to),
                  query: args.query?.trim(),
                });
          return { output: [{ type: "text", text }] };
        } catch (error) {
          context.abortSignal?.throwIfAborted();
          return toolErrorResult(error instanceof Error ? error.message : "Could not read memory.");
        }
      },
    }),
    { promptSnippet: "Browse, search and read original exchanges, including before compaction" },
  );
}

export function createMemoryExtension(resolve: MemoryAccess) {
  return defineExtension({
    name: ROUTER_MEMORY_EXTENSION,
    tools: [memoryTool(resolve)],
  });
}
