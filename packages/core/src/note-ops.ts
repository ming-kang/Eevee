import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { DocumentReader, Tx } from "@earendil-works/pi-durable";
import type { CreateNoteRequest, Note, UpdateNoteRequest } from "@eevee/protocol";
import { NotesDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";

type NoteHost = DocumentReader & {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
};

export async function listNotes(reader: DocumentReader, context: Context): Promise<Note[]> {
  const doc = await reader.snapshot(NotesDoc, context);
  return doc?.notes.map((note) => ({ ...note })) ?? [];
}

function resolveNote(notes: readonly Note[], reference: string): Note {
  const name = reference.trim().replace(/^@/, "");
  const exact = notes.find((note) => note.id === name);
  if (exact !== undefined) return exact;
  const lower = name.toLowerCase();
  let match: Note | undefined;
  for (const note of notes) {
    if (note.title.toLowerCase() !== lower) continue;
    if (match !== undefined) {
      throw new ProjectError("note_ambiguous", `Several notes are titled "${name}"; use an id.`);
    }
    match = note;
  }
  if (match === undefined) throw new ProjectError("note_not_found", `Unknown note "${name}".`);
  return match;
}

export async function readNote(
  reader: DocumentReader,
  reference: string,
  context: Context,
): Promise<Note> {
  const doc = await reader.snapshot(NotesDoc, context);
  return { ...resolveNote(doc?.notes ?? [], reference) };
}

function noteTitle(title: string): string {
  if (title.trim() === "")
    throw new ProjectError("invalid_message", "Note title must not be empty.");
  return title.trim();
}

export function createNote(
  host: NoteHost,
  input: CreateNoteRequest,
  context: Context,
): Promise<Note> {
  const title = noteTitle(input.title);
  return host.commit(async (tx) => {
    const doc = await tx.doc(NotesDoc);
    let id: string;
    do id = `note-${randomBytes(6).toString("hex")}`;
    while (doc.notes.some((note) => note.id === id));
    const now = Date.now();
    const note: Note = { id, title, content: input.content ?? "", createdAt: now, updatedAt: now };
    doc.notes.push(note);
    return { ...note };
  }, context);
}

export function updateNote(
  host: NoteHost,
  reference: string,
  input: UpdateNoteRequest,
  context: Context,
): Promise<Note> {
  return host.commit(async (tx) => {
    const { notes } = await tx.doc(NotesDoc);
    const note = resolveNote(notes, reference);
    if (input.title !== undefined) note.title = noteTitle(input.title);
    if (input.content !== undefined) note.content = input.content;
    note.updatedAt = Date.now();
    return { ...note };
  }, context);
}

export function deleteNote(host: NoteHost, reference: string, context: Context): Promise<string> {
  return host.commit(async (tx) => {
    const { notes } = await tx.doc(NotesDoc);
    const note = resolveNote(notes, reference);
    notes.splice(
      notes.findIndex((item) => item.id === note.id),
      1,
    );
    return note.id;
  }, context);
}
