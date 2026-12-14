import type { Context } from "@earendil-works/chord/context";
import {
  type Cursor,
  type EntryId,
  type EntryRecord,
  type HookApi,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  UserEntry,
} from "@earendil-works/pi-durable";
import { type CheckpointBlocks, runningTasksNote } from "@eevee/agent";
import { estimateTokens, parseFilePart, ROUTER_MESSAGE_PREFIX } from "@eevee/protocol";
import { ROUTER_MESSAGE_ENTRY_KIND } from "./docs.ts";
import { routerOpening } from "./router-opening.ts";
import { formatTicketBrief, ticketForConversation } from "./ticket-ops.ts";
import { SPEC_CHANGED_NOTE } from "./worker-input.ts";

const MAX_BLOCK_TOKENS = 4096;
const MAX_MESSAGE_TOKENS = 1024;
const SCAN_PAGE_SIZE = 64;

function clip(text: string, maxTokens: number): string {
  const tokens = estimateTokens(text);
  if (tokens <= maxTokens) return text;
  return `${text.slice(0, Math.floor((text.length * maxTokens) / tokens)).trimEnd()} …`;
}

function direction(entry: EntryRecord): string | undefined {
  const router = entry.kind === ROUTER_MESSAGE_ENTRY_KIND;
  if (!router && !UserEntry.is(entry)) return undefined;
  const message = entry.model?.[0];
  if (message?.role !== "user") return undefined;
  let text =
    typeof message.content === "string"
      ? message.content
      : message.content
          .flatMap((part) => (part.type === "text" && !parseFilePart(part.text) ? [part.text] : []))
          .join("\n");
  if (router && text.startsWith(ROUTER_MESSAGE_PREFIX)) {
    text = text.slice(ROUTER_MESSAGE_PREFIX.length);
  }
  if (text.startsWith(SPEC_CHANGED_NOTE)) text = text.slice(SPEC_CHANGED_NOTE.length);
  text = text.replace(/^<ticket title="[^"]*">\n[\s\S]*?\n<\/ticket>(?:\n+|$)/, "").trim();
  if (!text) return undefined;
  return `[${router ? "Router" : "User"}]\n${clip(text, MAX_MESSAGE_TOKENS)}`;
}

async function directions(
  api: HookApi,
  firstKept: EntryId,
  context: Context,
): Promise<string | undefined> {
  const kept: string[] = [];
  let budget = MAX_BLOCK_TOKENS;
  let omitted = false;
  let cursor: Cursor | undefined;
  scan: do {
    const page = await api.entries(
      { maxEntryId: firstKept, order: "descending" },
      SCAN_PAGE_SIZE,
      cursor,
      context,
    );
    for (const entry of page.items) {
      if (ResetEntry.is(entry)) break scan;
      if (entry.id === firstKept) continue;
      const text = direction(entry);
      if (text === undefined) continue;
      const tokens = estimateTokens(text);
      if (tokens > budget) {
        omitted = true;
        break scan;
      }
      budget -= tokens;
      kept.unshift(text);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  if (kept.length === 0) return undefined;
  const note = omitted ? ["Earlier messages are omitted."] : [];
  return ["<directions>", ...note, kept.join("\n\n"), "</directions>"].join("\n");
}

async function ticket(api: HookApi, context: Context): Promise<string | undefined> {
  const current = await ticketForConversation(api, api.conversationId, context);
  if (current === undefined) return undefined;
  const brief = formatTicketBrief(current);
  if (estimateTokens(brief) <= MAX_BLOCK_TOKENS) return brief;
  return formatTicketBrief({
    title: current.title,
    body: "The Ticket is too long to include here. Use ticket read for its instructions and to-dos.",
    todos: [],
  });
}

async function backgroundTasks(api: HookApi, context: Context): Promise<string | undefined> {
  const note = await runningTasksNote(api, api.conversationId, context);
  return note === undefined ? undefined : `<background-tasks>\n${note}\n</background-tasks>`;
}

export const compactionCheckpoint: CheckpointBlocks = async ({ firstKept }, api, context) => {
  const recent = directions(api, firstKept, context);
  const blocks =
    api.conversationId === ROOT_CONVERSATION_ID
      ? await Promise.all([routerOpening(api, context), recent])
      : await Promise.all([ticket(api, context), recent, backgroundTasks(api, context)]);
  return blocks.filter((block) => block !== undefined);
};
