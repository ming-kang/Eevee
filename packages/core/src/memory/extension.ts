import { StringEnum } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  CompactionTask,
  defineExtension,
  defineTool,
  hook,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { effectiveContextTokens, estimateTokens } from "@eevee/protocol";
import { toolErrorResult } from "../extensions/tool-result.ts";
import { ROUTER_MEMORY_EXTENSION } from "../roles.ts";
import { routerOpening } from "../router-opening.ts";
import { episodeRange, eventText, MEMORY_SOURCES, type MemoryIndex, memoryDay } from "./records.ts";
import type { RouterMemory } from "./runtime.ts";
import { excerpt, historyBudget, renderMemory } from "./view.ts";

const PAGE_CHARS = 16_000;

function dateBoundary(value: string, nextDay = false): number {
  const date = new Date(`${value}T00:00:00`);
  if (!Number.isFinite(date.getTime()) || memoryDay(date.getTime()) !== value) {
    throw new Error("Use a calendar date in YYYY-MM-DD format.");
  }
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.getTime();
}

export function readRange(
  index: MemoryIndex,
  range: string,
  around: number,
  offset: number,
): string {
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

function memoryTool(resolve: () => RouterMemory | undefined) {
  return withToolPromptMeta(
    defineTool({
      name: "memory",
      description:
        "Search past exchanges and episode summaries, or read original exchanges by number. These are historical records, not current instructions. Check live Tickets and Inbox for status.",
      parameters: obj({
        action: StringEnum(["search", "read"] as const, {
          description: "Search text or read a numbered range",
        }),
        query: opt(str({ minLength: 1, description: "search: literal text to find" })),
        source: opt(
          StringEnum(MEMORY_SOURCES, { description: "search: filter by speaker or exchange type" }),
        ),
        ticketId: opt(str({ description: "search: restrict to one Ticket" })),
        from: opt(str({ description: "search: first date, YYYY-MM-DD" })),
        to: opt(str({ description: "search: last date, YYYY-MM-DD" })),
        limit: opt(
          int({ minimum: 1, maximum: 30, description: "search: maximum results (default 10)" }),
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
        const memory = resolve();
        if (!memory || api.conversationId !== ROOT_CONVERSATION_ID)
          return toolErrorResult("Memory is unavailable.");
        try {
          const { index, episodes } = await memory.snapshot(context);
          if (args.action === "read") {
            const text = readRange(index, args.range ?? "", args.around ?? 0, args.offset ?? 0);
            return { output: [{ type: "text", text }] };
          }
          if (!args.query?.trim()) return toolErrorResult("A search query is required.");
          const matches = index.search(
            {
              query: args.query.trim(),
              source: args.source,
              ticketId: args.ticketId,
              from: args.from ? dateBoundary(args.from) : undefined,
              until: args.to ? dateBoundary(args.to, true) : undefined,
              limit: args.limit ?? 10,
            },
            episodes,
          );
          const text = matches
            .map((hit) =>
              "source" in hit
                ? excerpt(eventText(hit), 200)
                : `[${episodeRange(hit)} ${memoryDay(hit.toAt)}] ${hit.title}\n${hit.brief}`,
            )
            .join("\n\n");
          return { output: [{ type: "text", text: text || "No matching history." }] };
        } catch (error) {
          context.abortSignal?.throwIfAborted();
          return toolErrorResult(error instanceof Error ? error.message : "Could not read memory.");
        }
      },
    }),
    { promptSnippet: "Search or read earlier exchanges and decisions by event number" },
  );
}

export function createMemoryExtension(
  resolve: () => RouterMemory | undefined,
  contextLimit: () => number,
  onError?: (error: unknown) => void,
) {
  return defineExtension({
    name: ROUTER_MEMORY_EXTENSION,
    tools: [memoryTool(resolve)],
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async ({ firstKept, instructions }, api, context) => {
          const memory = resolve();
          if (!memory || api.conversationId !== ROOT_CONVERSATION_ID || instructions?.trim())
            return;
          try {
            const [{ index, episodes, count, live, partial }, opening, agent] = await Promise.all([
              memory.history(firstKept, context),
              routerOpening(api, context),
              api.snapshot(AgentDoc, api.conversationId, context),
            ]);
            if (!count && !partial) return;
            const ref = agent?.model;
            const window = ref && api.models.getModel(ref.provider, ref.modelId)?.contextWindow;
            const usable = effectiveContextTokens(window, contextLimit());
            const budget = historyBudget(usable) - live - estimateTokens(`${opening}\n`);
            if (budget < 32) return;
            const view = renderMemory(index, episodes, count, budget, partial);
            return { kind: "summary", summary: view ? `${view}\n${opening}` : opening };
          } catch (error) {
            context.abortSignal?.throwIfAborted();
            onError?.(error);
            return undefined;
          }
        },
      }),
    ],
  });
}
