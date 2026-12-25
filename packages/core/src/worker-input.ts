import {
  type ConversationHandle,
  type InputSubmissionDraft,
  type JsonObject,
  LiveDoc,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  ASSIGNMENT_HEADING,
  ROUTER_MESSAGE_PREFIX,
  TASK_NOTIFICATION_ENTRY_KIND,
} from "@eevee/protocol";
import {
  ProjectIndexDoc,
  RouterMessageEntry,
  type WorkerQueueInput,
  type WorkerRunState,
} from "./docs.ts";

export function formatWorkerInitialContext(brief: string): string {
  return brief;
}

export async function enqueueWorkerInput(
  tx: Tx,
  state: WorkerRunState,
  input: WorkerQueueInput,
): Promise<void> {
  if (state.queue) {
    state.queue.inputs.push(input);
    return;
  }
  const index = await tx.doc(ProjectIndexDoc);
  index.nextTicketQueueSeq = (index.nextTicketQueueSeq ?? 0) + 1;
  state.queue = { seq: index.nextTicketQueueSeq, inputs: [input] };
}

export function workerInput(text: string, context?: string, initial = false) {
  const prefix =
    ROUTER_MESSAGE_PREFIX + (context ? `${context}\n\n` : "") + (initial ? ASSIGNMENT_HEADING : "");
  return {
    type: "input",
    whenBusy: "steer",
    content: prefix + text,
    entry: {
      kind: RouterMessageEntry.kind,
      data: { from: "router", ...(initial && { assignmentStart: prefix.length }) },
    },
  } satisfies InputSubmissionDraft;
}

function queueItemDraft(item: WorkerQueueInput, context?: string, initial = false) {
  if (item.notice === undefined) return workerInput(item.text, context, initial);
  return {
    type: "input",
    whenBusy: "steer",
    onAbort: "keep",
    content: item.text,
    entry: {
      kind: TASK_NOTIFICATION_ENTRY_KIND,
      data: item.notice as unknown as JsonObject,
    },
  } satisfies InputSubmissionDraft;
}

export async function admitWorkerInputs(
  tx: Tx,
  conversation: ConversationHandle,
  state: WorkerRunState,
  context?: string,
  initial = false,
): Promise<void> {
  const [first, ...rest] = state.queue?.inputs ?? [];
  if (!first) throw new Error("Cannot admit an empty Ticket queue.");
  const submission = await conversation.admit(tx, queueItemDraft(first, context, initial));
  if (initial) {
    const { run } = await tx.doc(LiveDoc, conversation.id);
    if (!run?.first || run.inputs[0] !== submission)
      throw new Error("Initial Worker input was not placed.");
    state.assignmentEntryId = run.first;
  }
  for (const item of rest) {
    const draft = queueItemDraft(item);
    await tx.appendEntry(conversation.id, {
      kind: draft.entry.kind,
      data: draft.entry.data,
      model: [{ role: "user", content: draft.content, timestamp: Date.now() }],
    });
  }
}
