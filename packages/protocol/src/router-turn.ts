import { REPLY_RECOVERY_ENTRY_KIND } from "./schemas/conversation-docs.ts";

export const GENUI_CHECK_ENTRY_KIND = "eevee.genui-check";

const FRAMING: ReadonlySet<string> = new Set([GENUI_CHECK_ENTRY_KIND, REPLY_RECOVERY_ENTRY_KIND]);

/** Whether Eevee wrote this entry around the user's messages rather than as a user prompt. */
export const isFramingEntry = ({ kind }: { readonly kind: string }) => FRAMING.has(kind);
