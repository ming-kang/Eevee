import {
  arr,
  bool,
  int,
  nullable,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import { NoteId } from "../ids.ts";

const localDate = "[0-9]{4}-[0-9]{2}-[0-9]{2}";
const date = str({ pattern: `^${localDate}$` });
const revision = int({ minimum: 0 });
export const NoteContainerSchema = nullable(
  str({ pattern: `^(?:${localDate}|${NoteId.source})$` }),
);
export type NoteContainer = Static<typeof NoteContainerSchema>;
export const NoteTodoSchema = oneOf(["todo", "done"]);
export type NoteTodo = Static<typeof NoteTodoSchema>;

export function isNoteDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

const placement = { id: NoteId.schema, in: NoteContainerSchema, todo: opt(NoteTodoSchema) };
export const NoteSchema = obj({ ...placement, text: str() });
export type Note = Static<typeof NoteSchema>;
export const NotePreviewSchema = obj({
  ...placement,
  preview: str(),
  childCount: int({ minimum: 0 }),
});
export type NotePreview = Static<typeof NotePreviewSchema>;

export const EditNoteRequestSchema = obj({
  id: opt(NoteId.schema),
  in: opt(NoteContainerSchema),
  after: opt(nullable(NoteId.schema)),
  text: opt(str()),
  todo: opt(nullable(NoteTodoSchema)),
  remove: opt(bool()),
  recursive: opt(bool()),
  expectedRevision: opt(revision),
});
export type EditNoteRequest = Static<typeof EditNoteRequestSchema>;
export const EditNoteResponseSchema = obj({ id: NoteId.schema, revision });
export type EditNoteResponse = Static<typeof EditNoteResponseSchema>;

export const NoteDatesSchema = obj({ dates: arr(date), revision });
export type NoteDates = Static<typeof NoteDatesSchema>;
export const NoteOutlineSchema = obj({ root: nullable(date), notes: arr(NoteSchema), revision });
export type NoteOutline = Static<typeof NoteOutlineSchema>;
export const NoteResponseSchema = obj({ note: NoteSchema, root: nullable(date), revision });
export type NoteResponse = Static<typeof NoteResponseSchema>;

export const SearchNotesQuerySchema = obj({
  query: opt(str()),
  todo: opt(NoteTodoSchema),
  cursor: opt(int({ minimum: 0 })),
});
export type SearchNotesQuery = Static<typeof SearchNotesQuerySchema>;
export const SearchNotesResponseSchema = obj({
  matches: arr(NotePreviewSchema),
  next: opt(int({ minimum: 0 })),
  revision,
});
export type SearchNotesResponse = Static<typeof SearchNotesResponseSchema>;

export const NoteBacklinksSchema = obj({
  notes: arr(NotePreviewSchema),
  messages: arr(
    obj({ entryId: int({ minimum: 1 }), source: oneOf(["user", "assistant"]), preview: str() }),
  ),
});
export type NoteBacklinks = Static<typeof NoteBacklinksSchema>;
