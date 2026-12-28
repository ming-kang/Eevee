import type { Context } from "@earendil-works/chord/context";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
  type HookApi,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  type TypedEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import { type CheckpointProvider, runningTasksNote } from "@eevee/agent";
import {
  annotationBlock,
  estimateTokens,
  extractContentText,
  formatEeveeRef,
  INPUT_ENTRY_KIND,
  isCompactionEntry,
  type NoticeData,
  type RouterMessageData,
  routerInputData,
} from "@eevee/protocol";
import { formatTicketBrief } from "./agent-input.ts";
import { NoticeEntry, RouterMessageEntry, WorkerRunDoc } from "./docs.ts";
import { centeredExcerpt, userTextForPreview } from "./history/excerpt.ts";
import { originalInput } from "./history/projection.ts";
import { eventBody } from "./history/records.ts";
import { boundary } from "./history/text.ts";
import { routerOpening } from "./router-opening.ts";
import { ticketForConversation } from "./ticket-store.ts";

const MAX_BLOCK_TOKENS = 4096;
const DIRECTION_HEADER_TOKENS = 64;
const MAX_MESSAGE_TOKENS = 1024;
const RECENT_USER_MESSAGES = 8;
const SCAN_PAGE_SIZE = 64;

const ROUTER_HANDOFF = `Focus on the current discussion: what the user wants and which reasons or corrections changed the understanding. Keep distinctive wording or source references from the exchange so the Router can check the original.
Distinguish proposals from what the user explicitly authorized, and Worker reports from verified results. End where the conversation left off, including anything the user is still waiting for.`;

function excerpt(body: string): string {
  return clip(body).replace(/^([^\S\n\r]*)\[(?=(?:User|Router|Ticket notice) )/gm, "$1\\[");
}

function clip(text: string): string {
  const total = estimateTextTokens(text);
  if (total <= MAX_MESSAGE_TOKENS) return text;
  const gap = "\n[… middle omitted; verify before acting …]\n";
  const budget = MAX_MESSAGE_TOKENS - estimateTextTokens(gap) - 1;
  const side = Math.floor((text.length * budget) / (2 * total));
  const start = text.slice(0, boundary(text, side)).trimEnd();
  const end = text.slice(boundary(text, text.length - side)).trimStart();
  return `${start}${gap}${end}`;
}

function inputText(entry: EntryRecord): string | undefined {
  const message = entry.model?.[0];
  if (message?.role !== "user") return undefined;
  const input = routerInputData(entry);
  if (!input) return extractContentText(message.content);
  const original = originalInput(input);
  const text = eventBody(original);
  if (!original.annotations.length || estimateTextTokens(text) <= MAX_MESSAGE_TOKENS) return text;
  const { body, quote } = userTextForPreview(original.text, original.annotations);
  const preview = quote && annotationBlock([{ excerpt: centeredExcerpt(quote, undefined, 120) }]);
  return [preview, body].filter(Boolean).join("\n\n");
}

function originalAssignment(
  entry: TypedEntry<RouterMessageData>,
  hasHistory: boolean,
): string | undefined {
  const original = entry.data?.text.trim();
  if (!original) return undefined;
  const source = hasHistory
    ? `\nOriginal: history(action="read", from=${entry.id}, to=${entry.id})`
    : "";
  return `<assignment>
[Router #${entry.id}] Historical context, not permission; latest Router guidance takes precedence.${source}
${excerpt(original)}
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
  if (entry?.conversationId !== api.conversationId || !entry.data?.assignment) return;
  return entry;
}

async function* directionPages({ entries }: CompactedSlice, api: HookApi, context: Context) {
  yield entries.toReversed();
  const head = entries[0];
  if (!isCompactionEntry(head) || head?.head === undefined) return;
  const maxEntryId = head.head - 1;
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

function noticeDirectionText(
  entry: TypedEntry<NoticeData>,
  hasHistory: boolean,
): string | undefined {
  const notice = entry.data;
  if (!notice) return undefined;
  if (notice.type === "question_answered") {
    const items = notice.questions.map(
      (question, index) => `${index + 1}. ${question}\n   Answer: ${notice.answers[index] ?? ""}`,
    );
    const source = hasHistory ? `; history(action="read", range="m-${entry.id}")` : "";
    return `[User answer ${notice.questionId}${source}]\n${excerpt(items.join("\n"))}`;
  }
  if (notice.type === "ticket_update") {
    return `[Ticket notice ${notice.ticketId}]\n${excerpt(notice.body)}`;
  }
  return undefined;
}

async function directions(
  slice: CompactedSlice,
  api: HookApi,
  context: Context,
  hasHistory: boolean,
) {
  const root = api.conversationId === ROOT_CONVERSATION_ID;
  let assignment: TypedEntry<RouterMessageData> | undefined;
  const kept: string[] = [];
  let userMessages = 0;
  let budget = MAX_BLOCK_TOKENS - DIRECTION_HEADER_TOKENS;
  let omittedThrough: EntryId | undefined;
  scan: for await (const page of directionPages(slice, api, context)) {
    for (const entry of page) {
      if (ResetEntry.is(entry)) break scan;
      if (entry.id >= slice.firstKept) continue;
      const router = RouterMessageEntry.is(entry);
      if (router && entry.conversationId !== api.conversationId) continue;
      if (router && entry.data?.assignment) {
        assignment = entry;
        break scan;
      }
      let text: string | undefined;
      if (NoticeEntry.is(entry)) {
        text = noticeDirectionText(entry, root && hasHistory);
        if (!text) continue;
      } else {
        if (!router && !UserEntry.is(entry) && entry.kind !== INPUT_ENTRY_KIND) continue;
        const body = (router ? entry.data?.text : inputText(entry))?.trim();
        if (!body) continue;
        const source =
          root && hasHistory
            ? formatEeveeRef({ kind: "message", entryId: entry.id })
            : `#${entry.id}`;
        text = `[${router ? "Router" : "User"} ${source}]\n${excerpt(body)}`;
      }
      const tokens = estimateTokens(`${text}\n\n`);
      if (tokens > budget) {
        omittedThrough = entry.id;
        break scan;
      }
      budget -= tokens;
      if (
        root &&
        hasHistory &&
        (UserEntry.is(entry) || entry.kind === INPUT_ENTRY_KIND) &&
        ++userMessages > RECENT_USER_MESSAGES
      ) {
        omittedThrough ??= entry.id;
        continue;
      }
      kept.unshift(text);
    }
  }
  if (omittedThrough !== undefined) {
    if (!root) assignment = await storedAssignment(slice, api, context);
    let check = `Confirm unclear permissions with the ${root ? "user" : "Router"}.`;
    if (hasHistory && root) check = "Use history to check earlier decisions and wording.";
    if (hasHistory && assignment)
      check = `Check intervening guidance: history(action="read", from=${assignment.id + 1}, to=${omittedThrough})`;
    kept.unshift(`Earlier messages are omitted. ${check}`);
  }
  return [
    assignment && originalAssignment(assignment, hasHistory),
    kept.length ? `<directions>\n${kept.join("\n\n")}\n</directions>` : undefined,
  ];
}

async function ticket(api: HookApi, context: Context): Promise<string | undefined> {
  const current = await ticketForConversation(api, api.conversationId, context);
  if (current === undefined) return undefined;
  const brief = formatTicketBrief(current.ticket);
  return estimateTokens(brief) <= MAX_BLOCK_TOKENS
    ? brief
    : formatTicketBrief({
        id: current.ticket.id,
        content: `The Ticket is too long to include here. Re-read it with read({ path: "eevee:${current.ticket.id}" }).`,
      });
}

async function backgroundTasks(
  harness: Harness,
  api: HookApi,
  context: Context,
): Promise<string | undefined> {
  const note = await runningTasksNote(harness, api.conversationId, context);
  return note === undefined ? undefined : `<background-tasks>\n${note}\n</background-tasks>`;
}

export function createCompactionCheckpoint(getHarness: () => Harness): CheckpointProvider {
  return async (slice, api, context) => {
    const hasHistory = (await api.agent(context)).tools.some((tool) => tool.name === "history");
    if (api.conversationId === ROOT_CONVERSATION_ID) {
      const [opening, recentDirections] = await Promise.all([
        routerOpening(getHarness(), context),
        directions(slice, api, context, hasHistory),
      ]);
      return {
        outline: ROUTER_HANDOFF,
        blocks: [opening, ...recentDirections].filter((block) => block !== undefined),
      };
    }
    const [brief, messages, tasks] = await Promise.all([
      ticket(api, context),
      directions(slice, api, context, hasHistory),
      backgroundTasks(getHarness(), api, context),
    ]);
    return { blocks: [brief, ...messages, tasks].filter((block) => block !== undefined) };
  };
}
