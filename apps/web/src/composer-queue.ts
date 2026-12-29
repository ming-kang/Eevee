import { INPUT_ENTRY_KIND, type QueuedConversationInput } from "@eevee/protocol";
import { type Draft, hasDraft } from "./drafts.ts";

export function isEmptyQueueEdit(draft: Draft): boolean {
  return !!draft.paused && !hasDraft(draft);
}

export function pendingUserInputs(inputs: readonly QueuedConversationInput[]) {
  return inputs.filter(
    (input) =>
      input.entryKind === undefined ||
      input.entryKind === "pi.user" ||
      input.entryKind === INPUT_ENTRY_KIND,
  );
}

export function queueView(inputs: readonly QueuedConversationInput[], open: boolean) {
  const ordered = inputs.toSorted(
    (a, b) => Number(a.mode === "followUp") - Number(b.mode === "followUp"),
  );
  return open ? ordered : ordered.slice(0, 1);
}

export function queuedRowText(
  input: Pick<QueuedConversationInput, "text" | "annotations">,
  attachmentLabel: string,
): string {
  const first = input.annotations?.[0];
  return input.text.trim() || first?.feedback || first?.excerpt || attachmentLabel;
}
