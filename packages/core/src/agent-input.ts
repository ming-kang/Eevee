import {
  type ConversationHandle,
  defineSignal,
  type InputEntry,
  type InputSubmissionDraft,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { str } from "@earendil-works/pi-schema";
import { type RouterMessageData, ticketTitle, WorkerId } from "@eevee/protocol";
import { pendingQuestionOf, runFailureOf } from "./agent-state.ts";
import {
  type AgentInput,
  AgentScheduleDoc,
  RouterMessageEntry,
  type StoredTicket,
  WorkerRunDoc,
} from "./docs.ts";
import { touchTicket, workerInTx } from "./ticket-store.ts";

export const WorkerReply = defineSignal({
  name: "eevee.worker-reply",
  version: 1,
  schema: str(),
});

export const ROUTER_MESSAGE_PREFIX = "[Router]\n";

const escapeAttribute = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

function ticketBriefTitle({ content }: Pick<StoredTicket, "content">): string {
  return ticketTitle(content) || "Ticket";
}

export function formatTicketBrief(ticket: Pick<StoredTicket, "id" | "content">): string {
  const title = ticketBriefTitle(ticket);
  return `<ticket id="${ticket.id}" title="${escapeAttribute(title)}">\n${ticket.content.trim()}\n</ticket>`;
}

export function steerInputDraft(
  content: InputSubmissionDraft["content"],
  entry: InputEntry,
  requestId?: string,
): InputSubmissionDraft {
  return {
    type: "input",
    whenBusy: "steer",
    onAbort: "keep",
    content,
    entry,
    ...(requestId === undefined ? {} : { requestId }),
  };
}

function inputDraft(input: AgentInput, ticket?: StoredTicket) {
  const { content, requestId } = input;
  if (input.kind === "task") return steerInputDraft(content, input.entry, requestId);
  const data: RouterMessageData = { text: content };
  let text = content;
  if (input.kind === "assignment" && ticket) {
    text = `${formatTicketBrief(ticket)}\n\n[Assignment]\n${content}`;
    data.assignment = { ticketId: ticket.id, title: ticketBriefTitle(ticket) };
  }
  return steerInputDraft(
    ROUTER_MESSAGE_PREFIX + text,
    { kind: RouterMessageEntry.kind, data },
    requestId,
  );
}

export async function admitInput(
  tx: Tx,
  conversation: ConversationHandle,
  input: AgentInput,
  permission: "direct" | "defer" | "start",
) {
  const id = input.conversationId;
  const router = id === ROOT_CONVERSATION_ID;
  const owner = router ? undefined : await workerInTx(tx, WorkerId.from(id));
  if (!router && (!owner || owner.worker.closedAt !== undefined)) return "discarded";
  if (conversation.id !== id) throw new Error("Agent input belongs to another conversation");
  if (permission === "defer") return "deferred";

  const live = await tx.doc(LiveDoc, id);
  if (input.kind === "task" && runFailureOf(live)) {
    await tx.appendEntry(id, {
      ...input.entry,
      model: [{ role: "user", content: input.content, timestamp: Date.now() }],
    });
    return "recorded";
  }
  if (owner && input.kind === "answer" && pendingQuestionOf(live)?.taskId === input.taskId) {
    if (permission !== "start") return "deferred";
    if ((await tx.signal(input.taskId, WorkerReply, "answer", input.content)) === "delivered") {
      touchTicket(owner.ticket);
      return "resumed";
    }
  }
  const draft = inputDraft(input, owner?.ticket);
  if (!owner || live.run) {
    await conversation.admit(tx, draft);
    return "admitted";
  }
  if (permission !== "start") return "deferred";
  const schedule = await tx.doc(AgentScheduleDoc);
  if (schedule.deliveryFrom[id] !== undefined) return "deferred";
  await conversation.admit(tx, draft);
  const first = (await tx.doc(LiveDoc, id)).run?.first;
  if (first === undefined) throw new Error(`Worker ${owner.worker.id} did not start`);
  schedule.deliveryFrom[id] = first;
  const state = await tx.doc(WorkerRunDoc, id);
  state.assignmentEntryId ??= first;
  delete owner.worker.failure;
  touchTicket(owner.ticket);
  return "started";
}

export async function submitInput(
  tx: Tx,
  conversation: ConversationHandle,
  input: AgentInput,
  permission: "direct" | "defer" = "direct",
): Promise<void> {
  const schedule = await tx.doc(AgentScheduleDoc);
  if (
    schedule.items.some(
      (item) => item.requestId === input.requestId && item.conversationId === input.conversationId,
    )
  )
    return;
  if ((await admitInput(tx, conversation, input, permission)) === "deferred")
    schedule.items.push(input);
}
