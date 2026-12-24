import type { TicketTextEditRequest } from "@eevee/protocol";

export type TicketDraft = { readonly base: string; readonly text: string };

export const startTicketDraft = (content: string): TicketDraft => ({
  base: content,
  text: content,
});

export const ticketDraftOutdated = (draft: TicketDraft, content: string): boolean =>
  draft.base !== content;

export const ticketDraftEdit = ({ base, text }: TicketDraft): TicketTextEditRequest | undefined =>
  text === base ? undefined : { oldText: base, newText: text };
