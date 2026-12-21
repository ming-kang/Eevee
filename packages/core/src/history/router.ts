import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  type Conversation,
  defineExtension,
  defineTool,
  ROOT_CONVERSATION_ID,
  type ToolRegistration,
  wrapTool,
} from "@earendil-works/pi-durable";
import { createReadTool } from "@earendil-works/pi-durable/tools";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { parseEeveeRef } from "@eevee/protocol";
import { toolErrorResult } from "../extensions/tool-result.ts";
import { ROUTER_HISTORY_EXTENSION } from "../roles.ts";
import { browseHistory, dateRange, listExchanges } from "./browse.ts";
import { syncEvents } from "./projection.ts";
import { messageLines, readRange, routerMessage } from "./read.ts";
import { ROUTER_HISTORY_SOURCES, type RouterHistoryIndex } from "./records.ts";

export type RouterHistoryAccess = () => { root: Conversation; index: RouterHistoryIndex };
type GetIndex = (context: Context) => Promise<RouterHistoryIndex>;

function routerHistoryTool(getIndex: GetIndex) {
  return withToolPromptMeta(
    defineTool({
      name: "history",
      description:
        "Browse by local date or search past exchanges. Listings are excerpts: read the original before relying on a past decision or exact wording. Cite messages as [source](eevee:m-42) using the URI from results; event numbers can change after a retry. Live Tickets and questions show current state.",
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
          const index = await getIndex(context);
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
          return toolErrorResult(
            error instanceof Error ? error.message : "Could not read history.",
          );
        }
      },
    }),
    { promptSnippet: "Browse, search and read original exchanges, including before compaction" },
  );
}

export function createRouterHistoryExtension(resolve: RouterHistoryAccess) {
  let pending = Promise.resolve();
  const getIndex: GetIndex = async (context) => {
    const { root, index } = resolve();
    const sync = () => syncEvents(root, index, context);
    pending = pending.then(sync, sync);
    await pending;
    return index;
  };

  return defineExtension<ToolRegistration>({
    name: ROUTER_HISTORY_EXTENSION,
    tools: [routerHistoryTool(getIndex)],
    wraps: [
      wrapTool(createReadTool(), (files) => ({
        ...files,
        description: `${files.description} For a past message, use its URI from history as the path (e.g. eevee:m-42).`,
        async execute(args, api, context) {
          const ref = parseEeveeRef(args.path);
          if (ref?.kind !== "message") return files.execute(args, api, context);
          if (api.conversationId !== ROOT_CONVERSATION_ID)
            throw new Error("History is unavailable.");
          const message = routerMessage(await getIndex(context), ref.entryId);
          return messageLines(message.text, args);
        },
      })),
    ],
  });
}
