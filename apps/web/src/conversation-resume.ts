import type { ConversationViewPayload } from "@eevee/protocol";

export function conversationResumeFrom(
  view: ConversationViewPayload | undefined,
): number | undefined {
  const newest = view?.entries.at(-1)?.id;
  return newest === undefined ? undefined : newest + 1;
}
