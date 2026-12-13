import type { Context } from "@earendil-works/chord/context";
import { contentText, type Message, type UserMessage } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type GenerationHooks,
  type Harness,
  type HookApi,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  UserEntry,
} from "@earendil-works/pi-durable";
import { estimateTokens, parseFilePart, ROUTER_MESSAGE_PREFIX } from "@eevee/protocol";
import { ROUTER_MESSAGE_ENTRY_KIND } from "./docs.ts";
import { formatTicketBrief, ticketForConversation } from "./ticket-ops.ts";
import { SPEC_CHANGED_NOTE } from "./worker-input.ts";

const MAX_BRIEF_TOKENS = 1024;
const MAX_GUIDANCE_TOKENS = 384;

function guidance(entry: EntryRecord) {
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
  return { source: router ? "Router" : "User", text };
}

async function priorGuidance(
  api: HookApi,
  firstKept: EntryId,
  context: Context,
): Promise<string[]> {
  const seen = new Set<string>();
  const lines: string[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries(
      { maxEntryId: firstKept, order: "descending" },
      64,
      cursor,
      context,
    );
    for (const entry of page.items) {
      if (entry.id === firstKept) continue;
      if (ResetEntry.is(entry)) return lines;
      const input = guidance(entry);
      if (!input || seen.has(input.source)) continue;
      seen.add(input.source);
      if (estimateTokens(input.text) <= MAX_GUIDANCE_TOKENS) {
        lines.unshift(`[${input.source}]\n${input.text}`);
      }
      if (seen.size === 2) return lines;
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return lines;
}

async function restoreOpening(
  harness: Harness,
  opening: UserMessage,
  messages: readonly Message[],
  api: HookApi,
  context: Context,
): Promise<UserMessage> {
  const head = await harness.commit((tx) => tx.latestHeadMarker(api.conversationId), context);
  if (!head || !CompactionEntry.is(head) || head.model?.[0]?.timestamp !== opening.timestamp) {
    return opening;
  }
  const ticket = await ticketForConversation(api, api.conversationId, context);
  if (!ticket) return opening;
  const brief = formatTicketBrief(ticket);
  const notes = await priorGuidance(api, head.head, context);
  const extra = [
    estimateTokens(brief) <= MAX_BRIEF_TOKENS
      ? brief
      : "The Ticket was too large to include in this summary. Use ticket read for its current instructions and to-dos.",
    ...notes,
  ].filter(
    (block) =>
      !messages.some(
        (m) =>
          (m.role === "user" || m.role === "toolResult") && contentText(m.content).includes(block),
      ),
  );
  if (!extra.length) return opening;
  return {
    ...opening,
    content: [
      { type: "text", text: [contentText(opening.content), ...extra].join("\n\n") } as const,
    ],
  };
}

export function createWorkerCheckpoint(
  getHarness: () => Harness,
): GenerationHooks["beforeRequest"] {
  const prepared = new WeakMap<UserMessage, UserMessage>();
  return async ({ messages }, api, context) => {
    if (api.conversationId === ROOT_CONVERSATION_ID) return undefined;
    const opening = messages.find((m) => m.role !== "system");
    if (opening?.role !== "user") return undefined;
    let restored = prepared.get(opening);
    if (restored === undefined) {
      restored = await restoreOpening(getHarness(), opening, messages, api, context);
      prepared.set(opening, restored);
    }
    if (restored === opening) return undefined;
    const replacement = restored;
    return { messages: messages.map((m) => (m === opening ? replacement : m)) };
  };
}
