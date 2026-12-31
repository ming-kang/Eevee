import {
  type ConversationHandle,
  type ConversationId,
  configure,
  type InputEntry,
  type InputSubmissionDraft,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { type RouterMessageData, ticketTitle, WorkerId } from "@eevee/protocol";
import { agentRunFactsOf } from "./agent-state.ts";
import {
  type AgentInput,
  AgentScheduleDoc,
  RouterMessageEntry,
  type TicketRecord,
  WorkerRunDoc,
} from "./docs.ts";
import { formatTicketBriefText } from "./ticket-brief.ts";
import { touchWorker, workerInTx } from "./ticket-store.ts";

export const ROUTER_MESSAGE_PREFIX = "[Router]\n";

function ticketBriefTitle({ content }: Pick<TicketRecord, "content">): string {
  return ticketTitle(content) || "Ticket";
}

export function formatTicketBrief(
  ticket: Pick<TicketRecord, "id" | "content"> & { readonly revision?: number },
): string {
  return formatTicketBriefText(ticket);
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

function inputParts(
  input: AgentInput,
  ticket?: Pick<TicketRecord, "id" | "content" | "revision">,
): { content: string; entry: InputEntry } {
  if (input.kind === "task") return { content: input.content, entry: input.entry };
  const data: RouterMessageData = { text: input.content };
  let text = input.content;
  if (input.kind === "assignment" && ticket) {
    const brief = formatTicketBrief(ticket);
    text = `${brief}\n\n[Assignment]\n${text}`;
    data.assignment = { ticketId: ticket.id, title: ticketBriefTitle(ticket) };
  }
  return {
    content: ROUTER_MESSAGE_PREFIX + text,
    entry: { kind: RouterMessageEntry.kind, data },
  };
}

function inputDraft(
  input: AgentInput,
  ticket?: Pick<TicketRecord, "id" | "content" | "revision">,
): InputSubmissionDraft {
  const { content, entry } = inputParts(input, ticket);
  return steerInputDraft(content, entry, input.requestId);
}

async function writeInput(
  tx: Tx,
  input: AgentInput,
  ticket?: Pick<TicketRecord, "id" | "content" | "revision">,
): Promise<void> {
  const { content, entry } = inputParts(input, ticket);
  const appended = await tx.appendEntry(input.conversationId, {
    ...entry,
    model: [{ role: "user", content, timestamp: Date.now() }],
  });
  await tx.createSubmission({
    type: "write",
    status: "done",
    conversationId: input.conversationId,
    requestId: input.requestId,
    entry: appended.id,
  });
}

export async function submitInput(
  tx: Tx,
  conversation: ConversationHandle,
  input: AgentInput,
  permission: "direct" | "defer" = "direct",
): Promise<void> {
  const id = input.conversationId;
  if (conversation.id !== id) throw new Error("Agent input belongs to another conversation");
  const router = id === ROOT_CONVERSATION_ID;
  const owner = router ? undefined : await workerInTx(tx, WorkerId.from(id));
  if (!router && (!owner || owner.worker.closedAt !== undefined)) return;

  const schedule = await tx.doc(AgentScheduleDoc);
  if (
    schedule.items.some(
      (item) => item.conversationId === id && item.requestId === input.requestId,
    ) ||
    (await tx.submissionByRequest(id, input.requestId)) !== undefined
  )
    return;

  const queued =
    permission === "defer" || schedule.items.some((item) => item.conversationId === id);
  if (!queued) {
    const { running, failure } = agentRunFactsOf(await tx.doc(LiveDoc, id));
    if (input.kind === "task" && failure) return writeInput(tx, input);
    if (router || running) {
      await conversation.admit(tx, inputDraft(input, owner?.ticket));
      return;
    }
  }
  schedule.items.push(input);
}

export async function activateInput(
  tx: Tx,
  id: ConversationId,
  conversation: ConversationHandle | undefined,
  available: boolean,
  directory?: string | ((tx: Tx, requestId: string) => Promise<void>),
): Promise<boolean> {
  const schedule = await tx.doc(AgentScheduleDoc);
  const [head, ...rest] = schedule.items.filter((item) => item.conversationId === id);
  if (!head) return false;
  const removeBatch = () => {
    schedule.items = schedule.items.filter((item) => item.conversationId !== id);
  };

  const router = id === ROOT_CONVERSATION_ID;
  const owner = router ? undefined : await workerInTx(tx, WorkerId.from(id));
  if (!conversation || (!router && (!owner || owner.worker.closedAt !== undefined))) {
    removeBatch();
    return false;
  }

  const { running, failure } = agentRunFactsOf(await tx.doc(LiveDoc, id));
  if (running) {
    await conversation.admit(tx, inputDraft(head, owner?.ticket));
    schedule.items.splice(
      schedule.items.findIndex((item) => item.conversationId === id),
      1,
    );
    return false;
  }
  if (schedule.deliveryFrom[id] !== undefined) return false;
  if (failure && head.kind === "task" && rest.every((item) => item.kind === "task")) {
    for (const item of [head, ...rest]) await writeInput(tx, item);
    removeBatch();
    return false;
  }
  if (!router && !available) return false;
  if (owner && typeof directory === "function") {
    await directory(tx, head.requestId);
    for (const item of [head, ...rest]) await writeInput(tx, item, owner.ticket);
    removeBatch();
    return false;
  }
  if (owner && typeof directory === "string") await configure(tx, id, { cwd: directory });

  await conversation.admit(tx, inputDraft(head, owner?.ticket));
  const first = (await tx.doc(LiveDoc, id)).run?.first;
  if (first === undefined) throw new Error(`Conversation ${id} did not start a run`);
  // One native input starts and settles the run. Companions get recording receipts, not answers.
  for (const item of rest) await writeInput(tx, item);
  removeBatch();

  if (!owner) return false;
  schedule.deliveryFrom[id] = first;
  if (head.kind === "assignment") {
    (await tx.doc(WorkerRunDoc, id)).assignmentEntryId = first;
  }
  delete owner.worker.failure;
  touchWorker(owner.worker);
  return true;
}
