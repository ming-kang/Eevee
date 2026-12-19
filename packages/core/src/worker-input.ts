import type { ConversationHandle, InputSubmissionDraft, Tx } from "@earendil-works/pi-durable";
import { ROUTER_MESSAGE_PREFIX, type TicketWorker } from "@eevee/protocol";
import { ROUTER_MESSAGE_ENTRY_KIND, type WorkerRunState } from "./docs.ts";

export const SPEC_CHANGED_NOTE =
  '[Ticket updated] Shared requirements or to-dos changed since you last read them. Call ticket(action="read") without a section to refresh the full brief before continuing.';

export const INDEPENDENT_CHECK_NOTE =
  "[Independent check: peers' reports, transcripts, and progress are unavailable. Workspace files are still shared.]";

export const ASSIGNMENT_HEADING = "[Assignment]\n";

export function specChangedNote(fromVersion?: number, toVersion?: number): string {
  if (fromVersion === undefined || toVersion === undefined || fromVersion === toVersion) {
    return SPEC_CHANGED_NOTE;
  }
  return `${SPEC_CHANGED_NOTE} (spec v${fromVersion} -> v${toVersion})`;
}

export function formatWorkerInitialContext(
  brief: string,
  history?: TicketWorker["history"],
): string {
  return history === "own" ? `${brief}\n\n${INDEPENDENT_CHECK_NOTE}` : brief;
}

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
  initial = false,
): Promise<void> {
  if (state.execution.kind !== "queued") throw new Error("Worker is not queued.");
  const [first, ...rest] = state.execution.inputs;
  if (!first) throw new Error("Cannot admit an empty Ticket queue.");
  await conversation.admit(
    tx,
    workerInput(initial ? `${ASSIGNMENT_HEADING}${first}` : first, context),
  );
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
