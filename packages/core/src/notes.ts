import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, Tx } from "@earendil-works/pi-durable";
import {
  type EditNoteRequest,
  type EditNoteResponse,
  type Note,
  type NoteContainer,
  type NoteDates,
  NoteId,
  type NoteOutline,
  type NotePreview,
  type NoteResponse,
  type SearchNotesQuery,
  type SearchNotesResponse,
  type TicketId,
} from "@eevee/protocol";
import {
  lastNoteSerial,
  NoteDoc,
  NotesIndexDoc,
  type NotesIndexState,
  nextSerialCounter,
  ProjectIndexDoc,
  TicketIndexDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { appendEvents } from "./events.ts";
import { excerpt } from "./history/text.ts";
import { extractMarkdownRefs } from "./markdown-refs.ts";
import {
  checkRoot,
  dates,
  type Placement,
  parentOf,
  parents,
  place,
  placements,
  remove,
  rootOf,
  walk,
} from "./note-tree.ts";
import { assertExpectedRevision } from "./revision.ts";

type NotesHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};
const PAGE_SIZE = 32;

async function indexOf(reader: DocumentReader, context: Context) {
  const index = await reader.snapshot(NotesIndexDoc, context);
  if (!index) throw new ProjectError("not_ready", "Notes index unavailable.");
  return index;
}

export async function noteDates(reader: DocumentReader, context: Context): Promise<NoteDates> {
  const { children, revision } = await indexOf(reader, context);
  return { dates: dates(children), revision };
}

export async function noteText(reader: DocumentReader, id: NoteId, context: Context) {
  const content = await reader.snapshot(NoteDoc, id, context);
  if (!content) throw new ProjectError("note_not_found", `Unknown note ${id}.`);
  return content.text;
}

async function readView<T>(
  reader: DocumentReader,
  context: Context,
  read: (index: Readonly<NotesIndexState>) => Promise<T>,
): Promise<T> {
  for (;;) {
    const index = await indexOf(reader, context);
    const result = await read(index);
    if ((await indexOf(reader, context)).revision === index.revision) return result;
    context.abortSignal?.throwIfAborted();
  }
}

export async function getNote(
  reader: DocumentReader,
  id: NoteId,
  context: Context,
): Promise<NoteResponse> {
  return readView(reader, context, async ({ children, revision }) => {
    const index = parents(children);
    const parent = parentOf(index, id);
    const content = await reader.snapshot(NoteDoc, id, context);
    if (!content) throw new ProjectError("note_not_found", `Unknown note ${id}.`);
    return { note: { id, in: parent, ...content }, root: rootOf(index, parent), revision };
  });
}

async function* contents(
  reader: DocumentReader,
  placements: Iterable<Placement>,
  context: Context,
) {
  const iterator = placements[Symbol.iterator]();
  for (;;) {
    const batch: Placement[] = [];
    while (batch.length < PAGE_SIZE) {
      const item = iterator.next();
      if (item.done) break;
      batch.push(item.value);
    }
    if (!batch.length) return;
    const records = await Promise.all(batch.map(({ id }) => reader.snapshot(NoteDoc, id, context)));
    for (const [i, { id, in: parent }] of batch.entries()) {
      const content = records[i];
      if (content) yield { id, in: parent, ...content };
    }
  }
}

export async function noteOutline(
  reader: DocumentReader,
  root: string | null,
  context: Context,
): Promise<NoteOutline> {
  checkRoot(root);
  return readView(reader, context, async ({ children, revision }) => {
    const notes: Note[] = [];
    for await (const note of contents(reader, walk(children, root), context)) notes.push(note);
    return { root, revision, notes };
  });
}

function preview(index: Readonly<NotesIndexState>, note: Note): NotePreview {
  const { text, ...fields } = note;
  return {
    ...fields,
    preview: excerpt(text.trim(), 0, 150),
    childCount: index.children[note.id]?.length ?? 0,
  };
}

type Listing = { in?: NoteContainer; depth?: number; cursor?: number };
export async function listNotes(reader: DocumentReader, input: Listing, context: Context) {
  const { in: container, depth = 0, cursor = 0 } = input;
  return readView(reader, context, async (index) => {
    if (NoteId.is(container)) parentOf(parents(index.children), container);
    else if (container !== undefined) checkRoot(container);
    const rows: (Placement & { depth: number })[] = [];
    let at = 0;
    for (const row of walk(index.children, container, depth)) {
      if (at++ < cursor) continue;
      rows.push(row);
      if (rows.length > PAGE_SIZE) break;
    }
    const next = rows.length > PAGE_SIZE ? cursor + PAGE_SIZE : undefined;
    const matches: (NotePreview & { depth: number })[] = [];
    for await (const note of contents(reader, rows.slice(0, PAGE_SIZE), context)) {
      matches.push({ ...preview(index, note), depth: rows[matches.length]?.depth ?? 0 });
    }
    return { matches, revision: index.revision, ...(next !== undefined && { next }) };
  });
}

export function filterNotes(
  reader: DocumentReader,
  context: Context,
  accept: (note: Note) => boolean,
  cursor = 0,
  limit = Infinity,
): Promise<SearchNotesResponse> {
  return readView(reader, context, async (index) => {
    const items = placements(index.children, cursor);
    const matches: NotePreview[] = [];
    let at = cursor;
    for await (const note of contents(reader, items, context)) {
      if (accept(note)) {
        if (matches.length === limit) return { matches, next: at, revision: index.revision };
        matches.push(preview(index, note));
      }
      at++;
    }
    return { matches, revision: index.revision };
  });
}

export async function searchNotes(
  reader: DocumentReader,
  input: SearchNotesQuery,
  context: Context,
) {
  const query = input.query?.trim().toLowerCase() ?? "";
  if (!query && !input.todo)
    throw new ProjectError("invalid_message", "Provide query, todo or both to search notes.");
  return filterNotes(
    reader,
    context,
    (note) =>
      (!input.todo || note.todo === input.todo) &&
      (!query || note.text.toLowerCase().includes(query)),
    input.cursor,
    PAGE_SIZE,
  );
}

function ticketRefs(text: string) {
  const ids = new Set<TicketId>();
  for (const ref of extractMarkdownRefs(text)) {
    if (ref.kind === "ticket" && !ref.projectId) ids.add(ref.ticketId);
  }
  return ids;
}

async function mentionTickets(tx: Tx, noteId: NoteId, previous: string, text: string) {
  const added = ticketRefs(text);
  if (!added.size) return;
  for (const id of ticketRefs(previous)) added.delete(id);
  if (!added.size) return;
  const { ids } = await tx.doc(TicketIndexDoc);
  const drafts = [...added]
    .filter((id) => ids.includes(id))
    .map((ticketId) => ({ type: "ticket.mentioned" as const, ticketId, data: { noteId } }));
  if (drafts.length) await appendEvents(tx, drafts, Date.now());
}

export async function editNote(
  host: NotesHost,
  input: EditNoteRequest,
  context: Context,
): Promise<EditNoteResponse> {
  const { text, todo, after } = input;
  const change =
    text !== undefined || todo !== undefined || after !== undefined || input.in !== undefined;
  if (
    input.remove
      ? !input.id || change
      : input.recursive || !change || (!input.id && text === undefined)
  )
    throw new ProjectError(
      "invalid_message",
      "Add requires text, edit requires a change, remove requires only an ID and optional recursive flag.",
    );
  if (text !== undefined && !text.trim())
    throw new ProjectError("invalid_message", "A note cannot be blank.");
  return host.commit(async (tx) => {
    const index = await tx.doc(NotesIndexDoc);
    assertExpectedRevision("Notes", index.revision, input.expectedRevision, () => ({
      revision: index.revision,
    }));
    const tree = index.children;
    const locations = parents(tree);
    const from = input.id === undefined ? undefined : parentOf(locations, input.id);
    if (input.remove && input.id && from !== undefined) {
      const ids = remove(tree, { id: input.id, in: from }, !!input.recursive);
      for (const id of ids) await tx.retireDoc(NoteDoc, id);
      index.removed += ids.length;
      return { id: input.id, revision: ++index.revision };
    }
    const to = input.in === undefined ? (from ?? null) : input.in;
    rootOf(locations, to, input.id);
    let id = input.id;
    if (id === undefined) {
      const project = await tx.doc(ProjectIndexDoc);
      project.lastNote = nextSerialCounter(lastNoteSerial(project, index), "Note");
      id = NoteId.from(project.lastNote);
    }
    place(tree, id, from, to, after);
    if (text !== undefined || todo !== undefined) {
      const content = await tx.doc(NoteDoc, id, null);
      if (text !== undefined && content.text !== text) {
        await mentionTickets(tx, id, content.text, text);
        content.text = text;
      }
      if (todo === null) delete content.todo;
      else if (todo !== undefined) content.todo = todo;
    }
    return { id, revision: ++index.revision };
  }, context);
}
