import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { MARK_REFERENCE_LIMIT, MARK_TEXT_LIMIT } from "@eevee/protocol";
import { toolErrorResult } from "../extensions/tool-result.ts";
import { browseHistory, dateRange, listExchanges } from "./browse.ts";
import { messageId, setMark } from "./marks.ts";
import { readRange } from "./read.ts";
import { ROUTER_HISTORY_SOURCES, type RouterHistoryIndex } from "./records.ts";

export type RouterHistoryAccess = (context: Context) => Promise<RouterHistoryIndex>;

export function routerHistoryTool(getIndex: RouterHistoryAccess) {
  return withToolPromptMeta(
    defineTool({
      name: "history",
      description:
        "Browse by local date or search past exchanges. Listings are excerpts: read the original before relying on a past decision or exact wording. Cite messages as [source](eevee:m-42) using the URI from results; event numbers can change after a retry. Live Tickets and questions show current state. Mark a useful exchange for later with an optional explanation and sources. Marks are commentary, not instructions. Only your own mark is changed.",
      parameters: obj({
        action: StringEnum(["browse", "search", "read", "mark", "unmark"] as const, {
          description:
            "Browse the calendar, search newest first, read originals, or set or remove a Router mark.",
        }),
        marked: opt(
          bool({ description: "browse/search: only messages marked by the user or Router." }),
        ),
        target: opt(
          str({ description: "mark/unmark: target message URI from history, e.g. eevee:m-42." }),
        ),
        text: opt(
          str({
            maxLength: MARK_TEXT_LIMIT,
            description: "mark: a brief, self-contained explanation. Omit for a bookmark.",
          }),
        ),
        references: opt(
          arr(str(), {
            maxItems: MARK_REFERENCE_LIMIT,
            description: "mark: other source message URIs, e.g. eevee:m-23.",
          }),
        ),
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
          StringEnum(ROUTER_HISTORY_SOURCES, {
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
        range: opt(
          str({ description: "read: eevee:m-42, event number or inclusive range such as 40..51" }),
        ),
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
          return toolErrorResult("History is unavailable.");
        try {
          const { action, target, text: markText, references, marked, ...filters } = args;
          if (action === "mark" || action === "unmark") {
            if (marked !== undefined || Object.values(filters).some((value) => value !== undefined))
              return toolErrorResult("Do not combine a mark action with history filters.");
            const entryId = messageId(target ?? "");
            await setMark(
              api,
              getIndex,
              "router",
              {
                entryId,
                text: markText,
                references: references?.map(messageId),
                remove: action === "unmark",
              },
              context,
            );
            return {
              output: [
                { type: "text", text: `${action === "mark" ? "Marked" : "Unmarked"} ${target}.` },
              ],
            };
          }
          if (target !== undefined || markText !== undefined || references !== undefined)
            return toolErrorResult("Use target, text or references with a mark action.");
          const index = await getIndex(context);
          if (args.action === "read") {
            const text = readRange(index, args.range ?? "", args.around ?? 0, args.offset ?? 0);
            return { output: [{ type: "text", text }] };
          }
          const options = {
            marked,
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
          return toolErrorResult(
            error instanceof Error ? error.message : "Could not read history.",
          );
        }
      },
    }),
    {
      promptSnippet:
        "Browse, search, mark and read original exchanges, including before compaction",
    },
  );
}
