import { arr, int, lit, num, obj, opt, type Static, str } from "@earendil-works/pi-schema";

export const NoteIdSchema = str({ pattern: "^note-[a-z0-9]{12}$" });
export type NoteId = Static<typeof NoteIdSchema>;

export const NoteSchema = obj({
  id: NoteIdSchema,
  title: str({ minLength: 1 }),
  content: str(),
  createdAt: num(),
  updatedAt: num(),
  revision: int({ minimum: 1 }),
});
export type Note = Static<typeof NoteSchema>;

export const CreateNoteProperties = {
  title: str({ minLength: 1 }),
  content: opt(str()),
} as const;
export const CreateNoteRequestSchema = obj(CreateNoteProperties);
export type CreateNoteRequest = Static<typeof CreateNoteRequestSchema>;

export const RevisionSchema = int({ minimum: 1 });

export const UpdateNoteRequestSchema = obj({
  title: opt(str({ minLength: 1 })),
  content: opt(str()),
  expectedRevision: opt(RevisionSchema),
});
export type UpdateNoteRequest = Static<typeof UpdateNoteRequestSchema>;

export const NoteResponseSchema = obj({ note: NoteSchema });
export type NoteResponse = Static<typeof NoteResponseSchema>;
export const ListNotesResponseSchema = obj({ notes: arr(NoteSchema) });
export type ListNotesResponse = Static<typeof ListNotesResponseSchema>;
export const DeleteNoteResponseSchema = obj({ ok: lit(true), id: NoteIdSchema });
export const DeleteRequestSchema = obj({ expectedRevision: opt(RevisionSchema) });
export type DeleteRequest = Static<typeof DeleteRequestSchema>;
export type DeleteNoteResponse = Static<typeof DeleteNoteResponseSchema>;
