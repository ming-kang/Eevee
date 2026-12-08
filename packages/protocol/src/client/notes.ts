import {
  type CreateNoteRequest,
  DeleteNoteResponseSchema,
  type DeleteRequest,
  ListNotesResponseSchema,
  NoteResponseSchema,
  type UpdateNoteRequest,
} from "../schemas/note.ts";
import type { HttpTransport } from "./transport.ts";

export function createNotesClient(transport: HttpTransport) {
  const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/notes`;
  const path = (projectId: string, noteId: string) =>
    `${base(projectId)}/${encodeURIComponent(noteId)}`;
  return {
    listNotes: (projectId: string, signal?: AbortSignal) =>
      transport.get(base(projectId), ListNotesResponseSchema, signal),
    getNote: (projectId: string, noteId: string, signal?: AbortSignal) =>
      transport.get(path(projectId, noteId), NoteResponseSchema, signal),
    createNote: (projectId: string, input: CreateNoteRequest, signal?: AbortSignal) =>
      transport.post(base(projectId), NoteResponseSchema, input, signal),
    updateNote: (
      projectId: string,
      noteId: string,
      input: UpdateNoteRequest,
      signal?: AbortSignal,
    ) => transport.patch(path(projectId, noteId), NoteResponseSchema, input, signal),
    deleteNote: (projectId: string, noteId: string, input?: DeleteRequest, signal?: AbortSignal) =>
      transport.requestJson(
        "DELETE",
        path(projectId, noteId),
        DeleteNoteResponseSchema,
        input,
        signal,
      ),
  };
}

export type NotesClient = ReturnType<typeof createNotesClient>;
