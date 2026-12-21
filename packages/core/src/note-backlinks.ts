import type { Context } from "@earendil-works/chord/context";
import type { Conversation, DocumentReader } from "@earendil-works/pi-durable";
import { type NoteBacklinks, type NoteId, splitAnnotations } from "@eevee/protocol";
import { findExchanges } from "./history/projection.ts";
import type { RouterHistoryAccess } from "./history/router.ts";
import { excerpt } from "./history/text.ts";
import { extractMarkdownRefs } from "./markdown-refs.ts";
import { filterNotes, noteText } from "./notes.ts";

function linksTo(text: string, id: NoteId, role?: "user" | "assistant") {
  return (
    text.includes(id) &&
    extractMarkdownRefs(text, role).some((ref) => ref.kind === "note" && ref.noteId === id)
  );
}

export async function noteBacklinks(
  reader: DocumentReader,
  root: Conversation,
  id: NoteId,
  context: Context,
  history?: RouterHistoryAccess,
): Promise<NoteBacklinks> {
  await noteText(reader, id, context);
  const { matches: notes } = await filterNotes(
    reader,
    context,
    (note) => note.id !== id && linksTo(note.text, id),
  );
  const messages: NoteBacklinks["messages"] = [];
  const events = findExchanges(root, await history?.(context), id, context);
  for await (const { source, entryId, text } of events) {
    if (source !== "user" && source !== "assistant") continue;
    const { annotations, body } =
      source === "user" ? splitAnnotations(text) : { annotations: [], body: text };
    const quote = annotations.find((item) => item.source?.kind === "note" && item.source.id === id);
    if (!quote && !linksTo(body, id, source)) continue;
    const label = quote?.feedback?.trim() || body.trim() || quote?.excerpt.trim() || id;
    messages.push({ entryId, source, preview: excerpt(label, 0, 150) });
  }
  return { notes, messages };
}
