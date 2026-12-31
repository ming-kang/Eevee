import type { Context } from "@earendil-works/chord/context";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  type Cursor,
  type EntryId,
  type Harness,
  type HookApi,
  LiveDoc,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  type TypedEntry,
} from "@earendil-works/pi-durable";
import { type CheckpointProvider, runningTasksNote } from "@eevee/agent";
import {
  estimateTokens,
  formatEeveeRef,
  isCompactionEntry,
  type RouterMessageData,
} from "@eevee/protocol";
import { formatTicketBrief } from "./agent-input.ts";
import { RouterMessageEntry, WorkerRunDoc } from "./docs.ts";
import { projectExchanges } from "./history/projection.ts";
import { eventBody } from "./history/records.ts";
import { boundary } from "./history/text.ts";
import { retryableFailure } from "./router-retry.ts";
import { ticketForConversation } from "./ticket-store.ts";

const MAX_BLOCK_TOKENS = 4096;
const DIRECTION_HEADER_TOKENS = 64;
const MAX_MESSAGE_TOKENS = 1024;
const SCAN_PAGE_SIZE = 64;

const ROUTER_HANDOFF = `Help your future self pick up the conversation naturally. Write in the user's language.

Capture what matters to the user and how your shared understanding evolved. Preserve their corrections, the distinctions they took care to make and the reasons behind important choices.

When exploring an idea together, carry forward what made it interesting, including questions and disagreements that remain open.

Keep the last substantive exchange from both sides, especially proposals, examples, wording or the order of alternatives a later reply might refer to.

Distinguish proposals from decisions. Note what's still open and what you owe the user.`;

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

async function failedTurnQuote(
  { reason, firstKept }: CompactedSlice,
  api: HookApi,
  context: Context,
) {
  if (reason !== "manual") return;
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  const first = retryableFailure(live)?.first;
  if (first === undefined || first >= firstKept) return;
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries(
      { minEntryId: first, order: "descending" },
      SCAN_PAGE_SIZE,
      cursor,
      context,
    );
    for (const entry of page.items) {
      if (ResetEntry.is(entry)) return;
      if (entry.conversationId !== api.conversationId || entry.model?.[0]?.role !== "user")
        continue;
      const [input] = projectExchanges(entry);
      if (!input || (input.source !== "user" && input.source !== "question")) continue;
      if (entry.id >= firstKept) return;
      const text = clip(eventBody(input).trim());
      if (!text) return;
      const source =
        input.source === "question"
          ? (input.questionId ?? `m-${entry.id}`)
          : formatEeveeRef({ kind: "message", entryId: entry.id });
      return { attribution: `Last user input in the failed turn (${source}):`, text };
    }
    cursor = page.next;
  } while (cursor !== undefined);
}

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

async function directions(
  slice: CompactedSlice,
  api: HookApi,
  context: Context,
  hasHistory: boolean,
) {
  let assignment: TypedEntry<RouterMessageData> | undefined;
  const kept: string[] = [];
  let budget = MAX_BLOCK_TOKENS - DIRECTION_HEADER_TOKENS;
  let omittedThrough: EntryId | undefined;
  scan: for await (const page of directionPages(slice, api, context)) {
    for (const entry of page) {
      if (ResetEntry.is(entry)) break scan;
      if (entry.id >= slice.firstKept) continue;
      if (!RouterMessageEntry.is(entry) || entry.conversationId !== api.conversationId) continue;
      if (entry.data?.assignment) {
        assignment = entry;
        break scan;
      }
      const body = entry.data?.text.trim();
      if (!body) continue;
      const text = `[Router #${entry.id}]\n${excerpt(body)}`;
      const tokens = estimateTokens(`${text}\n\n`);
      if (tokens > budget) {
        omittedThrough = entry.id;
        break scan;
      }
      budget -= tokens;
      kept.unshift(text);
    }
  }
  if (omittedThrough !== undefined) {
    assignment = await storedAssignment(slice, api, context);
    const check =
      hasHistory && assignment
        ? `Check intervening guidance: history(action="read", from=${assignment.id + 1}, to=${omittedThrough})`
        : "Confirm unclear permissions with the Router.";
    kept.unshift(`Earlier messages are omitted. ${check}`);
  }
  return [
    assignment && originalAssignment(assignment, hasHistory),
    kept.length ? `<directions>\n${kept.join("\n\n")}\n</directions>` : undefined,
  ];
}

async function ticket(api: HookApi, context: Context): Promise<string | undefined> {
  const current = await ticketForConversation(api, api.conversationId, context);
  return current === undefined ? undefined : formatTicketBrief(current.ticket);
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
    if (api.conversationId === ROOT_CONVERSATION_ID)
      return {
        outline: ROUTER_HANDOFF,
        blocks: [],
        includeFiles: false,
        quote: await failedTurnQuote(slice, api, context),
      };
    const hasHistory = (await api.agent(context)).tools.some((tool) => tool.name === "history");
    const [brief, messages, tasks] = await Promise.all([
      ticket(api, context),
      directions(slice, api, context, hasHistory),
      backgroundTasks(getHarness(), api, context),
    ]);
    return { blocks: [brief, ...messages, tasks].filter((block) => block !== undefined) };
  };
}
