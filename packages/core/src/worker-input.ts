import type { UserMessage } from "@earendil-works/pi-ai";
import {
  type ConversationHandle,
  type InputSubmissionDraft,
  type Tx,
  UserEntry,
} from "@earendil-works/pi-durable";
import { type InputMode, ROUTER_MESSAGE_PREFIX } from "@eevee/protocol";
import { ROUTER_MESSAGE_ENTRY_KIND, type TicketRunState, type WorkerInput } from "./docs.ts";

export const SPEC_CHANGED_NOTE =
  "The Ticket's spec or to-dos changed since you last read it. Run ticket read before continuing.";

function pendingInputs(state: TicketRunState): WorkerInput[] {
  const pending = state.pendingPrompt;
  return typeof pending === "string"
    ? [{ from: state.pendingPromptFrom ?? "user", content: pending }]
    : (pending ?? []);
}

export function queueWorkerInput(state: TicketRunState, input: WorkerInput): void {
  if (state.pendingPrompt === undefined && state.today === undefined) delete state.specVersionRead;
  if (!Array.isArray(state.pendingPrompt)) state.pendingPrompt = pendingInputs(state);
  state.pendingPrompt.push(input);
  delete state.pendingPromptFrom;
}

export function workerInput(
  { from, content }: WorkerInput,
  context?: string,
  mode: InputMode = "steer",
): InputSubmissionDraft {
  const prefix =
    (from === "router" ? ROUTER_MESSAGE_PREFIX : "") + (context ? `${context}\n\n` : "");
  return {
    type: "input",
    whenBusy: mode,
    content: !prefix
      ? content
      : typeof content === "string"
        ? prefix + content
        : [{ type: "text", text: prefix.trimEnd() }, ...content],
    ...(from === "router"
      ? { entry: { kind: ROUTER_MESSAGE_ENTRY_KIND, data: { from: "router" } } }
      : {}),
  };
}

export async function admitWorkerInputs(
  tx: Tx,
  conversation: ConversationHandle,
  state: TicketRunState,
  context?: string,
): Promise<void> {
  const [first, ...rest] = pendingInputs(state);
  if (!first) throw new Error("Cannot admit an empty Ticket queue.");
  await conversation.admit(tx, workerInput(first, context));
  // Durable admits once per commit; append the rest to the same opening turn.
  for (const input of rest) {
    const { entry, content } = workerInput(input);
    const model: UserMessage[] = [{ role: "user", content, timestamp: Date.now() }];
    if (entry) await tx.appendEntry(conversation.id, { ...entry, model });
    else await tx.appendEntry(UserEntry, conversation.id, { model });
  }
  delete state.pendingPrompt;
  delete state.pendingPromptFrom;
  delete state.queueSeq;
  delete state.queuedNoticed;
}
