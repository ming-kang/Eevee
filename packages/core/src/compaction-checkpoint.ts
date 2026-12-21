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
import { type CheckpointProvider, runningTasksNote } from "@eevee/agent";
import { estimateTokens, parseFilePart, routerInputText } from "@eevee/protocol";
import { ROUTER_MESSAGE_ENTRY_KIND } from "./docs.ts";
import { ROUTER_CONTINUITY_NOTE, routerOpening } from "./router-opening.ts";
import { formatTicketBrief } from "./ticket-ops.ts";
import { ticketForConversation } from "./ticket-store.ts";
import { ticketContent } from "./views.ts";
import { formatWorkerInitialContext } from "./worker-input.ts";

const MAX_BLOCK_TOKENS = 4096;
const MAX_MESSAGE_TOKENS = 1024;
const SCAN_PAGE_SIZE = 64;

const ROUTER_HANDOFF = `## Conversation
What the user wants, why it matters and how the discussion evolved. Keep names, dates and references that will help the Router find the original exchanges again.

## Decisions & Open Questions
Distinguish the user's decisions, corrections and rejections from the Router's proposals or inferences. Preserve reasons, conditions and unresolved disagreements. Do not turn casual remarks into standing instructions.

## Current Work
What the user is waiting for, commitments and blockers. Distinguish Worker reports from results the Router has verified or accepted.

## Continuation
Where the conversation left off, including any unanswered request. Do not invent next steps or treat a discussion as authorization to act.`;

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
  const raw =
    typeof message.content === "string"
      ? message.content
      : message.content
          .flatMap((part) => (part.type === "text" && !parseFilePart(part.text) ? [part.text] : []))
          .join("\n");
  const text = routerInputText(raw);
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
  const brief = formatTicketBrief(ticketContent(current.ticket, current.worker));
  const rendered =
    estimateTokens(brief) <= MAX_BLOCK_TOKENS
      ? brief
      : formatTicketBrief({
          title: current.ticket.title,
          body: "The Ticket is too long to include here. Use ticket read for its instructions and to-dos.",
          todos: [],
        });
  return formatWorkerInitialContext(rendered, current.worker.history);
}

async function backgroundTasks(api: HookApi, context: Context): Promise<string | undefined> {
  const note = await runningTasksNote(api, api.conversationId, context);
  return note === undefined ? undefined : `<background-tasks>\n${note}\n</background-tasks>`;
}

export const compactionCheckpoint: CheckpointProvider = async ({ firstKept }, api, context) => {
  const recent = directions(api, firstKept, context);
  if (api.conversationId === ROOT_CONVERSATION_ID) {
    const [opening, recentDirections] = await Promise.all([routerOpening(api, context), recent]);
    return {
      outline: ROUTER_HANDOFF,
      blocks: [`${opening}\n${ROUTER_CONTINUITY_NOTE}`, recentDirections].filter(
        (block) => block !== undefined,
      ),
    };
  }
  const [brief, messages, tasks] = await Promise.all([
    ticket(api, context),
    recent,
    backgroundTasks(api, context),
  ]);
  return { blocks: [brief, messages, tasks].filter((block) => block !== undefined) };
};
