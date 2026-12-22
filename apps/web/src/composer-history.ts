import { type ConversationViewPayload, extractContentText } from "@eevee/protocol";
import { parseUserReferences } from "./message-references.ts";
import { splitAnnotations } from "./quote.ts";

export function sentMessages(entries: ConversationViewPayload["entries"] = []): string[] {
  const texts = entries.flatMap(({ kind, model }) => {
    if (kind !== "pi.user") return [];
    const source = (model ?? []).map(({ content }) => extractContentText(content)).join("\n");
    return parseUserReferences(splitAnnotations(source).body).text.trim() || [];
  });
  return texts.filter((text, index) => text !== texts[index - 1]);
}

export type Recall = { readonly at: number; readonly text: string };

export function recallMessage(
  sent: readonly string[],
  text: string,
  recall: Recall | undefined,
  step: "older" | "newer",
): Recall | undefined {
  const current = recall?.text === text ? recall : undefined;
  if (!current && (text || step === "newer")) return undefined;
  const at = (current?.at ?? sent.length) + (step === "older" ? -1 : 1);
  if (at < 0) return current;
  return at > sent.length ? undefined : { at, text: sent[at] ?? "" };
}
