import { joinReply, mayHoldGenui, type ReplyPart, type replyParts, splitReply } from "@eevee/genui";
import type { Locale, Translate } from "../i18n-core.ts";
import { genuiRuntime, loadGenui } from "./loader.ts";

export type ReadReply = (reply: string) => readonly ReplyPart[];

/** Reads `genui` fences as the code blocks they show as when nothing renders them. */
export const plainReply: ReadReply = (text) => [{ kind: "markdown", text }];

export const replyText = (read: ReadReply, reply: string) => joinReply(read(reply));

export function replyReader(
  runtime: { readonly replyParts: typeof replyParts } | "failed" | undefined,
  locale: Locale,
  t: Translate,
): ReadReply {
  if (runtime === "failed") return plainReply;
  if (runtime) return (reply) => runtime.replyParts(reply, locale);
  return (reply) => splitReply(reply, () => `[${t("Interactive block")}]`);
}

/** For text that leaves the page: waits for the language when any of the replies needs it. */
export async function loadReplyReader(
  replies: Iterable<string>,
  locale: Locale,
  t: Translate,
): Promise<ReadReply> {
  if (![...replies].some(mayHoldGenui)) return plainReply;
  await loadGenui();
  return replyReader(genuiRuntime(), locale, t);
}
