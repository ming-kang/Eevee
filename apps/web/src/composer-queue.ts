import type { QueuedConversationInput } from "@eevee/protocol";

export function pendingUserInputs(inputs: readonly QueuedConversationInput[]) {
  return inputs.filter((input) => input.entryKind === undefined || input.entryKind === "pi.user");
}

export function restoreQueuedText(current: string, inputs: readonly { text: string }[]): string {
  return [current, ...inputs.map(({ text }) => text)].filter(Boolean).join("\n\n");
}
