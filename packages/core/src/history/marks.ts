import type { Context } from "@earendil-works/chord/context";
import { defineEntry, type Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
  type Actor,
  type MarkRequest,
  MarkRequestSchema,
  parseEeveeRef,
  parseWithSchema,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { routerMessage } from "./read.ts";
import type { RouterHistoryAccess } from "./records.ts";

export const MarkEntry = defineEntry<MarkRequest & { author: Actor }>("eevee.history-mark");

export function messageId(uri: string) {
  const ref = parseEeveeRef(uri);
  if (ref?.kind !== "message")
    throw new ProjectError("invalid_message", "Use a message URI such as eevee:m-42.");
  return ref.entryId;
}

export async function setMark(
  host: Pick<Harness, "commit">,
  access: RouterHistoryAccess,
  author: Actor,
  input: MarkRequest,
  context: Context,
) {
  const { entryId, text, references, remove } = parseWithSchema(
    MarkRequestSchema,
    input,
    "MarkRequest",
  );
  if (remove && (text !== undefined || references !== undefined))
    throw new ProjectError("invalid_message", "Remove a mark without text or references.");
  const related = [...new Set(references)].filter((id) => id !== entryId);
  const data = remove
    ? { entryId, author, remove: true }
    : { entryId, author, text: text?.trim() ?? "", references: related };

  for (;;) {
    const index = await access(context);
    const { through } = index.position();
    for (const id of [entryId, ...related]) routerMessage(index, id);
    const saved = await host.commit(async (tx) => {
      if ((await tx.latestEntryId(ROOT_CONVERSATION_ID)) !== through) return false;
      await tx.appendEntry(MarkEntry, ROOT_CONVERSATION_ID, { data });
      return true;
    }, context);
    if (saved) return;
    context.abortSignal?.throwIfAborted();
  }
}
