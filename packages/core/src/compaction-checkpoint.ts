import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  CompactionEntry,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type HookApi,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  type TypedEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import { type CheckpointProvider, type ContextSnapshot, runningTasksNote } from "@eevee/agent";
import {
  estimateTokens,
  formatEeveeRef,
  type NoticeData,
  parseFilePart,
  routerInputText,
} from "@eevee/protocol";
import { NoticeEntry, RouterMessageEntry, WorkerRunDoc } from "./docs.ts";
import type { RouterHistoryAccess } from "./history/records.ts";
import { LISTED_MARKS, routerOpening } from "./router-opening.ts";
import { formatTicketBrief } from "./ticket-ops.ts";
import { ticketForConversation } from "./ticket-store.ts";

const MAX_BLOCK_TOKENS = 4096;
const MAX_MESSAGE_TOKENS = 1024;
const SCAN_PAGE_SIZE = 64;

const ROUTER_HANDOFF = `## Conversation
What the user wants, why it matters and how the discussion evolved. Keep names, dates and references that will help the Router find the original exchanges again.

## Decisions & Open Questions
Distinguish the user's decisions, corrections and rejections from the Router's proposals or inferences. Preserve reasons, conditions and unresolved disagreements. Do not turn casual remarks into standing instructions.

## Current Work
What the user is waiting for, commitments and blockers. Distinguish Worker replies, including those linked under ## Reports, from results the Router has verified and delivered.

## Continuation
Where the conversation left off, including any unanswered request. Do not invent next steps or treat a discussion as authorization to act.`;

function clip(text: string): string {
  const budget = MAX_MESSAGE_TOKENS - 2;
  const total = estimateTextTokens(text);
  if (total <= budget) return text;
  let chars = Math.max(32, Math.floor(text.length * (budget / total)));
  while (chars > 32 && estimateTextTokens(text.slice(0, chars)) > budget)
    chars = Math.floor(chars * 0.9);
  const prefix = text.slice(0, chars);
  return `${(prefix.isWellFormed() ? prefix : prefix.slice(0, -1)).trimEnd()} …`;
}

function askRouterAnswerText(entry: EntryRecord): string | undefined {
  const message = entry.model?.find((m) => m.role === "toolResult");
  if (message?.role !== "toolResult" || message.toolName !== "ask_router" || message.isError)
    return undefined;
  return routerInputText(contentText(message.content)) || undefined;
}

function inputText(entry: EntryRecord): string | undefined {
  const message = entry.model?.[0];
  if (message?.role !== "user") return undefined;
  return typeof message.content === "string"
    ? message.content
    : message.content
        .flatMap((part) => (part.type === "text" && !parseFilePart(part.text) ? [part.text] : []))
        .join("\n");
}

function originalAssignment(entry: EntryRecord, start: number): string | undefined {
  const original = inputText(entry)?.slice(start).trim();
  if (!original) return undefined;
  return `<assignment>
[Router #${entry.id}] Historical grant; latest Router guidance takes precedence.
Original: history(action="read", from=${entry.id}, to=${entry.id})
${clip(original)}
</assignment>`;
}

type CompactedSlice = Parameters<CheckpointProvider>[0];

async function hasResetBetween(
  fromId: EntryId,
  toId: EntryId,
  api: HookApi,
  context: Context,
): Promise<boolean> {
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries(
      {
        minEntryId: (fromId + 1) as EntryId,
        maxEntryId: toId,
        order: "ascending",
      },
      SCAN_PAGE_SIZE,
      cursor,
      context,
    );
    if (page.items.some((entry) => ResetEntry.is(entry))) return true;
    cursor = page.next;
  } while (cursor !== undefined);
  return false;
}

async function storedAssignment(
  { firstKept, entries }: CompactedSlice,
  api: HookApi,
  context: Context,
) {
  if (entries[0] && ResetEntry.is(entries[0])) return;
  const run = await api.snapshot(WorkerRunDoc, api.conversationId, context);
  const id = run?.assignmentEntryId;
  if (id === undefined || id >= firstKept) return;
  if (await hasResetBetween(id, firstKept, api, context)) return;
  const entry = await api.entry(RouterMessageEntry, id, context);
  if (entry?.conversationId !== api.conversationId || entry.data?.assignmentStart === undefined)
    return;
  return originalAssignment(entry, entry.data.assignmentStart);
}

async function* directionPages(
  { firstKept, entries }: CompactedSlice,
  snapshot: ContextSnapshot,
  api: HookApi,
  context: Context,
) {
  const head =
    entries[0] ??
    (await snapshot(api.conversationId, context, firstKept).catch(() => undefined))?.entries[0];
  if (entries[0]) {
    yield entries.toReversed();
    if (!CompactionEntry.is(head)) return;
  }
  const maxEntryId = head && "head" in head && head.head ? head.head - 1 : firstKept;
  if (maxEntryId < 1) return;
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries(
      { maxEntryId: maxEntryId as EntryId, order: "descending" },
      SCAN_PAGE_SIZE,
      cursor,
      context,
    );
    yield page.items;
    cursor = page.next;
  } while (cursor !== undefined);
}

export function noticeDirectionText(
  entry: Pick<TypedEntry<NoticeData>, "data">,
  source: string,
): string | undefined {
  const notice = entry.data;
  if (!notice) return undefined;
  if (notice?.type === "question_answered") {
    const items = notice.questions.map(
      (question, index) => `${index + 1}. ${question}\n   Answer: ${notice.answers[index] ?? ""}`,
    );
    return `[User answer ${source}]\n${items.join("\n")}`;
  }
  if (notice?.type === "ticket_update") {
    return `[Ticket notice ${source}]\n${notice.body}`;
  }
  return undefined;
}

export async function directions(
  slice: CompactedSlice,
  api: HookApi,
  context: Context,
  snapshot: ContextSnapshot,
) {
  const root = api.conversationId === ROOT_CONVERSATION_ID;
  let assignment: string | undefined;
  const kept: string[] = [];
  const omission = "Earlier messages are omitted.";
  let budget = MAX_BLOCK_TOKENS - estimateTokens(`<directions>\n${omission}\n</directions>`);
  let omitted = false;
  scan: for await (const page of directionPages(slice, snapshot, api, context)) {
    for (const entry of page) {
      if (ResetEntry.is(entry)) break scan;
      if (entry.id >= slice.firstKept) continue;
      const router = RouterMessageEntry.is(entry);
      if (router && entry.conversationId !== api.conversationId) continue;
      if (router && entry.data?.assignmentStart !== undefined) {
        assignment = originalAssignment(entry, entry.data.assignmentStart);
        break scan;
      }
      const source = root ? formatEeveeRef({ kind: "message", entryId: entry.id }) : `#${entry.id}`;
      let text: string | undefined;
      const askAnswer = askRouterAnswerText(entry);
      if (askAnswer !== undefined) {
        text = `[Router ${source}]\n${clip(askAnswer)}`;
      } else if (NoticeEntry.is(entry)) {
        const noticeText = noticeDirectionText(entry, source);
        if (!noticeText) continue;
        text = clip(noticeText);
      } else {
        if (!router && !UserEntry.is(entry)) continue;
        const raw = inputText(entry);
        if (!raw) continue;
        const body = router ? routerInputText(raw) : raw.trim();
        if (!body) continue;
        text = `[${router ? "Router" : "User"} ${source}]\n${clip(body)}`;
      }
      const tokens = estimateTokens(`${text}\n\n`);
      if (tokens > budget) {
        omitted = true;
        break scan;
      }
      budget -= tokens;
      kept.unshift(text);
    }
  }
  if (omitted && !root) assignment = await storedAssignment(slice, api, context);
  if (kept.length === 0) return [assignment];
  const note = omitted ? [omission] : [];
  return [assignment, ["<directions>", ...note, kept.join("\n\n"), "</directions>"].join("\n")];
}

async function ticket(api: HookApi, context: Context): Promise<string | undefined> {
  const current = await ticketForConversation(api, api.conversationId, context);
  if (current === undefined) return undefined;
  const brief = formatTicketBrief(current.ticket);
  return estimateTokens(brief) <= MAX_BLOCK_TOKENS
    ? brief
    : formatTicketBrief({
        id: current.ticket.id,
        content: `The Ticket is too long to include here. Re-read it with read("eevee:${current.ticket.id}").`,
      });
}

async function backgroundTasks(api: HookApi, context: Context): Promise<string | undefined> {
  const note = await runningTasksNote(api, api.conversationId, context);
  return note === undefined ? undefined : `<background-tasks>\n${note}\n</background-tasks>`;
}

async function markedMessages(history: RouterHistoryAccess | undefined, context: Context) {
  try {
    return (await history?.(context))?.search({ marked: true, limit: LISTED_MARKS + 1 });
  } catch {
    context.abortSignal?.throwIfAborted();
    return undefined;
  }
}

export function createCompactionCheckpoint(
  snapshot: ContextSnapshot,
  history?: RouterHistoryAccess,
): CheckpointProvider {
  return async (slice, api, context) => {
    const recent = directions(slice, api, context, snapshot);
    if (api.conversationId === ROOT_CONVERSATION_ID) {
      const marked = await markedMessages(history, context);
      const [opening, recentDirections] = await Promise.all([
        routerOpening(api, context, marked),
        recent,
      ]);
      return {
        outline: ROUTER_HANDOFF,
        blocks: [opening, ...recentDirections].filter((block) => block !== undefined),
      };
    }
    const [brief, messages, tasks] = await Promise.all([
      ticket(api, context),
      recent,
      backgroundTasks(api, context),
    ]);
    return { blocks: [brief, ...messages, tasks].filter((block) => block !== undefined) };
  };
}
