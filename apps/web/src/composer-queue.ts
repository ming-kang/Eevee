import type { QueuedConversationInput } from "@eevee/protocol";

export function pendingUserInputs(inputs: readonly QueuedConversationInput[]) {
  return inputs.filter((input) => input.entryKind === undefined || input.entryKind === "pi.user");
}

export function restoreQueuedText(current: string, inputs: readonly { text: string }[]): string {
  return [current, ...inputs.map(({ text }) => text)].filter(Boolean).join("\n\n");
}

export function joinedRestoredText(restored: readonly { text: string }[]): string {
  return restored
    .map(({ text }) => text)
    .filter(Boolean)
    .join("\n\n");
}

export function queuedRowText(input: { readonly text: string }, attachmentLabel: string): string {
  return input.text.trim() ? input.text : attachmentLabel;
}
