import type { ConversationHandle, InputSubmissionDraft, Tx } from "@earendil-works/pi-durable";
import { ROUTER_MESSAGE_PREFIX } from "@eevee/protocol";
import { ROUTER_MESSAGE_ENTRY_KIND, type WorkerRunState } from "./docs.ts";

export const SPEC_CHANGED_NOTE =
  "The Ticket's spec or to-dos changed since you last read it. Run ticket read before continuing.";

export function workerInput(text: string, context?: string) {
  return {
    type: "input",
    whenBusy: "steer",
    content: ROUTER_MESSAGE_PREFIX + (context ? `${context}\n\n` : "") + text,
    entry: { kind: ROUTER_MESSAGE_ENTRY_KIND, data: { from: "router" } },
  } satisfies InputSubmissionDraft;
}

export async function admitWorkerInputs(
  tx: Tx,
  conversation: ConversationHandle,
  state: WorkerRunState,
  context?: string,
): Promise<void> {
  if (state.execution.kind !== "queued") throw new Error("Worker is not queued.");
  const [first, ...rest] = state.execution.inputs;
  if (!first) throw new Error("Cannot admit an empty Ticket queue.");
  await conversation.admit(tx, workerInput(first, context));
  // Durable admits once per commit; append the rest to the same opening turn.
  for (const text of rest) {
    const { entry, content } = workerInput(text);
    await tx.appendEntry(conversation.id, {
      ...entry,
      model: [{ role: "user", content, timestamp: Date.now() }],
    });
  }
  state.execution = { kind: "running" };
}
