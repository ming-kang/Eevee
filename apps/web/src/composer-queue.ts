import type { QueuedConversationInput } from "@eevee/protocol";
import { parseUserReferences } from "./message-references.ts";
import { splitAnnotations } from "./quote.ts";

export function pendingUserInputs(inputs: readonly QueuedConversationInput[]) {
  return inputs.filter((input) => input.entryKind === undefined || input.entryKind === "pi.user");
}

export function queuedRowText(input: { readonly text: string }, attachmentLabel: string): string {
  const { body, annotations } = splitAnnotations(input.text);
  const { text, references } = parseUserReferences(body);
  const first = annotations[0];
  return (
    text.trim() ||
    first?.feedback ||
    first?.excerpt ||
    references.map((reference) => reference.label).join(", ") ||
    attachmentLabel
  );
}
