import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type Cursor,
  type DocumentReader,
  type EntryId,
  InboxDoc,
  type InboxItem,
  ROOT_CONVERSATION_ID,
  type Storage,
} from "@earendil-works/pi-durable";
import { clipText, parseNoticeData, type Ticket, type TicketWorker } from "@eevee/protocol";
import { NoticeEntry } from "./docs.ts";
import type { RouterHistoryAccess, RouterHistoryIndex } from "./history/records.ts";
import { summarizeReplyText } from "./ticket-results.ts";
import { workerConversationId } from "./ticket-workers.ts";

const PAGE = 128;

export function queuedWorkerMessage(item: InboxItem) {
  if (item.mode !== "steer" || item.entry?.kind !== NoticeEntry.kind) return;
  const notice = parseNoticeData(item.entry.data);
  return notice?.type === "ticket_message" ? notice : undefined;
}

export function messagePreview(text: string) {
  const summary = summarizeReplyText(text);
  if (summary) return summary;
  const body = text
    .trim()
    .replace(/^```[^\n]*\n/, "")
    .replace(/```$/, "")
    .trim();
  return clipText((body || text).replace(/\s+/g, " ").trim(), 160);
}

function offer(worker: TicketWorker, order: number, role: "router" | "worker", text: string) {
  if (order <= (worker.lastMessage?.order ?? 0)) return;
  worker.lastMessage = { role, order, preview: messagePreview(text) };
}

function* exchanges(
  index: RouterHistoryIndex,
  owner: Ticket,
  source: "dispatch" | "worker",
  context: Context,
) {
  let cursor: number | undefined;
  for (;;) {
    context.abortSignal?.throwIfAborted();
    const page = index.search({ ownerTicketId: owner.id, source, limit: PAGE, cursor });
    for (const event of page) {
      if (event.ticketId === owner.id && event.source === source && event.workerId) {
        yield { workerId: event.workerId, entryId: event.entryId, text: event.text };
      }
    }
    const last = page.at(-1);
    if (!last || page.length < PAGE) return;
    cursor = last.id;
  }
}

// A queued notice can land after a newer answer. Submission IDs share the session's entry ID sequence.
async function resolveReports(
  storage: Storage,
  pending: Map<number, { worker: TicketWorker; text: string }>,
  context: Context,
) {
  const remaining = new Set<TicketWorker>();
  let floor = Infinity;
  for (const { worker } of pending.values()) {
    remaining.add(worker);
    floor = Math.min(floor, worker.lastMessage?.order ?? 0);
  }
  let cursor: Cursor | undefined;
  while (remaining.size) {
    context.abortSignal?.throwIfAborted();
    const page = await storage.scanSubmissions(
      { conversationId: ROOT_CONVERSATION_ID, order: "descending" },
      PAGE,
      cursor,
      context,
    );
    for (const submission of page.items) {
      if (submission.id <= floor) return;
      if (submission.type !== "input" || !submission.entry) continue;
      const report = pending.get(submission.entry);
      if (!report || !remaining.delete(report.worker)) continue;
      offer(report.worker, submission.id, "worker", report.text);
      if (!remaining.size) return;
    }
    if (page.next === undefined) return;
    cursor = page.next;
  }
}

export async function attachTicketMessages(
  ticket: Ticket,
  reader: DocumentReader,
  storage: Storage,
  history: RouterHistoryAccess,
  context: Context,
) {
  if (!ticket.workers.length) return;
  const workers = new Map(ticket.workers.map((worker) => [worker.id, worker]));
  for (const worker of ticket.workers) {
    const reply = worker.reply;
    if (reply)
      worker.lastMessage = { role: "worker", order: reply.entryId, preview: reply.summary ?? "" };
  }
  // Read queued items first so a notice placed during the read cannot fall between both views.
  const inbox = await reader.snapshot(InboxDoc, ROOT_CONVERSATION_ID, context);
  for (const item of inbox?.items ?? []) {
    const notice = queuedWorkerMessage(item);
    if (notice?.ticketId !== ticket.id) continue;
    const worker = workers.get(notice.workerId);
    if (worker) offer(worker, item.id, "worker", notice.body);
  }
  const index = await history(context);
  for (const event of exchanges(index, ticket, "dispatch", context)) {
    const worker = workers.get(event.workerId);
    if (worker) offer(worker, event.entryId, "router", event.text);
  }
  const pending = new Map<number, { worker: TicketWorker; text: string }>();
  for (const event of exchanges(index, ticket, "worker", context)) {
    const worker = workers.get(event.workerId);
    if (worker && event.entryId > (worker.lastMessage?.order ?? 0))
      pending.set(event.entryId, { worker, text: event.text });
  }
  await resolveReports(storage, pending, context);
  for (const worker of ticket.workers) {
    const last = worker.lastMessage;
    if (!last || last.preview || last.order !== worker.reply?.entryId) continue;
    const owner = workerConversationId(worker.id);
    const record = await storage.entry(owner, last.order as EntryId, context);
    if (record?.entry.conversationId !== owner || !AssistantEntry.is(record.entry)) continue;
    const message = record.entry.model?.[0];
    if (message?.role === "assistant") last.preview = messagePreview(contentText(message.content));
  }
}
