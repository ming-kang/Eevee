import type { NoteId, ProjectId } from "../ids.ts";
import {
  type EditNoteRequest,
  EditNoteResponseSchema,
  NoteBacklinksSchema,
  NoteDatesSchema,
  NoteOutlineSchema,
  NoteResponseSchema,
  type SearchNotesQuery,
  SearchNotesResponseSchema,
} from "../schemas/notes.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export function createNotesClient(transport: HttpTransport) {
  const base = (projectId: ProjectId) => `/projects/${encodeURIComponent(projectId)}/notes`;
  const note = (projectId: ProjectId, id: NoteId) => `${base(projectId)}/${encodeURIComponent(id)}`;
  return {
    listNoteDates: (projectId: ProjectId, signal?: AbortSignal) =>
      transport.get(`${base(projectId)}/dates`, NoteDatesSchema, signal),
    getNotes: (projectId: ProjectId, root: string | null, signal?: AbortSignal) =>
      transport.get(
        `${base(projectId)}${buildQuery({ date: root ?? undefined })}`,
        NoteOutlineSchema,
        signal,
      ),
    getNote: (projectId: ProjectId, id: NoteId, signal?: AbortSignal) =>
      transport.get(note(projectId, id), NoteResponseSchema, signal),
    getNoteBacklinks: (projectId: ProjectId, id: NoteId, signal?: AbortSignal) =>
      transport.get(`${note(projectId, id)}/backlinks`, NoteBacklinksSchema, signal),
    searchNotes: (projectId: ProjectId, opts?: SearchNotesQuery & { signal?: AbortSignal }) =>
      transport.get(
        `${base(projectId)}/search${buildQuery({
          query: opts?.query,
          todo: opts?.todo,
          cursor: opts?.cursor,
        })}`,
        SearchNotesResponseSchema,
        opts?.signal,
      ),
    editNote: (projectId: ProjectId, input: EditNoteRequest, signal?: AbortSignal) =>
      transport.patch(base(projectId), EditNoteResponseSchema, input, signal),
  };
}
