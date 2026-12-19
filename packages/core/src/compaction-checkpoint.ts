import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type GenerationHooks,
  type HookApi,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  type CheckpointProvider,
  type ContextSnapshot,
  checkpointSummary,
  extractFileOps,
  runningTasksNote,
} from "@eevee/agent";
import { estimateTokens, parseFilePart, ROUTER_MESSAGE_PREFIX } from "@eevee/protocol";
import { ROUTER_MESSAGE_ENTRY_KIND } from "./docs.ts";
import { ROUTER_CONTINUITY_NOTE, routerOpening } from "./router-opening.ts";
import { formatTicketBrief } from "./ticket-ops.ts";
import { ticketForConversation } from "./ticket-store.ts";
import { ticketContent } from "./views.ts";
import {
  ASSIGNMENT_HEADING,
  formatWorkerInitialContext,
  INDEPENDENT_CHECK_NOTE,
  SPEC_CHANGED_NOTE,
} from "./worker-input.ts";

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
  if (text.startsWith(SPEC_CHANGED_NOTE)) {
    text = text
      .slice(SPEC_CHANGED_NOTE.length)
      .replace(/^ \(spec v\d+ -> v\d+\)/, "")
      .trimStart();
  }
  text = text.replace(/^<ticket title="[^"]*">\n[\s\S]*?\n<\/ticket>(?:\n+|$)/, "").trimStart();
  if (text.startsWith(INDEPENDENT_CHECK_NOTE)) {
    text = text.slice(INDEPENDENT_CHECK_NOTE.length).trimStart();
  }
  if (text.startsWith(ASSIGNMENT_HEADING)) {
    text = text.slice(ASSIGNMENT_HEADING.length);
  }
  text = text.trim();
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

function missingTicket(text: string): boolean {
  return text.includes("<summary>") && !/<summary>\s*<ticket title=/.test(text);
}

async function workerFiles(
  entries: readonly EntryRecord[],
  snapshot: ContextSnapshot,
  api: HookApi,
  context: Context,
) {
  let range = entries;
  while (CompactionEntry.is(range[0])) {
    const head = range[0];
    const summary = head.model?.[0];
    if (!head.head || summary?.role !== "user" || !missingTicket(contentText(summary.content)))
      break;
    // A native summary has no reliable file list. Read the pre-cut view, excluding the first retained entry.
    const previous = await snapshot(api.conversationId, context, head.head);
    if (previous?.entries.at(-1)?.id !== head.head) break;
    range = [...previous.entries.slice(0, -1), ...range.slice(1)];
  }
  return extractFileOps(range);
}

export function createCompactionCheckpoints(snapshot: ContextSnapshot) {
  const checkpoint: CheckpointProvider = async ({ firstKept, entries }, api, context) => {
    const recent = directions(api, firstKept, context);
    if (api.conversationId === ROOT_CONVERSATION_ID) {
      const [opening, recentDirections] = await Promise.all([routerOpening(api, context), recent]);
      return {
        blocks: [`${opening}\n${ROUTER_CONTINUITY_NOTE}`, recentDirections].filter(
          (block) => block !== undefined,
        ),
      };
    }
    const [brief, messages, tasks, fileOps] = await Promise.all([
      ticket(api, context),
      recent,
      backgroundTasks(api, context),
      workerFiles(entries, snapshot, api, context),
    ]);
    return { blocks: [brief, messages, tasks].filter((block) => block !== undefined), fileOps };
  };

  const restoreWorker: GenerationHooks["beforeRequest"] = async ({ messages }, api, context) => {
    const index = messages.findIndex((message) => message.role !== "system");
    const first = messages[index];
    if (first?.role !== "user") return;
    const text = contentText(first.content);
    if (!missingTicket(text)) return;

    // Native compaction has no after-hook. Only repair a real compaction head, never a user message.
    const head = (await snapshot(api.conversationId, context))?.head;
    const summary = head?.model?.[0];
    if (
      !head?.head ||
      !CompactionEntry.is(head) ||
      summary?.role !== "user" ||
      contentText(summary.content) !== text
    )
      return;
    const key = `eevee.handoff:${head.id}`;
    let content = await api.memo<string>(key, context);
    if (content === undefined) {
      const { blocks, fileOps } = await checkpoint(
        { firstKept: head.head, entries: [head] },
        api,
        context,
      );
      if (!fileOps) return;
      const restored = text.replace(
        /<summary>([\s\S]*)<\/summary>/,
        (_, body: string) =>
          `<summary>\n${checkpointSummary(body, fileOps, blocks).summary}\n</summary>`,
      );
      content = await api.memo(key, restored, context);
    }
    return { messages: messages.with(index, { ...first, content }) };
  };
  return { checkpoint, restoreWorker };
}
