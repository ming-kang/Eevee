import { StringEnum } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, lit, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  EditNoteResponseSchema,
  formatEeveeRef,
  NoteContainerSchema,
  NoteId,
  type NotePreview,
  NoteTodoSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { editNote, listNotes, searchNotes } from "../notes.ts";
import { projectToolError, singleLine, toolErrorResult, toolResult } from "./tool-result.ts";

const container = opt(
  str({
    pattern: `^(?:root|[0-9]{4}-[0-9]{2}-[0-9]{2}|${NoteId.source})$`,
    description:
      'Use "root" for undated notes, YYYY-MM-DD or a parent note ID. Omit to list root and all dates, add at root, or keep the current parent.',
  }),
);
const id = { ...NoteId.schema, description: "edit or remove: note ID, e.g. n-1." };
const depth = opt(
  int({ minimum: 0, maximum: 5, description: "list: levels below direct children (default 0)." }),
);
const cursor = opt(
  int({ minimum: 0, description: "list or search: continue with the returned cursor." }),
);
const query = opt(str({ description: "search: text to find across all notes." }));
const expectedRevision = opt(
  int({ minimum: 0, description: "add, edit or remove: optional Notes revision guard." }),
);
const text = str({
  description: "add or edit: full Markdown for one note, including any newlines.",
});
const patch = {
  in: container,
  todo: opt(
    StringEnum(["todo", "done", "none"] as const, {
      description: "search: filter by todo or done. add or edit: set todo state (none clears it).",
    }),
  ),
  after: opt(
    str({
      pattern: `^(?:${NoteId.source}|first)$`,
      description:
        'add or edit: place after a sibling ID or use "first". Omit to append when adding or moving.',
    }),
  ),
};
const recursive = opt(
  bool({ description: "remove: delete descendants too (default lifts children up)." }),
);
const inputSchema = union([
  obj({ action: lit("list"), in: container, depth, cursor }),
  obj({ action: lit("search"), query, todo: patch.todo, cursor }),
  obj({ action: lit("add"), expectedRevision, text, ...patch }),
  obj({ action: lit("edit"), expectedRevision, id, text: opt(text), ...patch }),
  obj({ action: lit("remove"), expectedRevision, id, recursive }),
]);
const previews = obj({
  matches: arr(
    obj({
      id: NoteId.schema,
      in: NoteContainerSchema,
      todo: opt(NoteTodoSchema),
      preview: str(),
      childCount: int({ minimum: 0 }),
      depth: opt(int({ minimum: 0 })),
    }),
  ),
  next: opt(int({ minimum: 0 })),
  revision: int({ minimum: 0 }),
});
const past = { add: "Added", edit: "Updated", remove: "Removed" };

function noteLink(noteId: NoteId) {
  return formatEeveeRef({ kind: "note", noteId });
}

function row(note: NotePreview & { depth?: number }, all: boolean) {
  const mark = note.todo === undefined ? "" : note.todo === "done" ? "[x] " : "[ ] ";
  const showParent = note.depth === undefined || (all && note.depth === 0 && note.in !== null);
  const location = showParent ? `in ${note.in ?? "root"}, ` : "";
  const children = `${note.childCount} ${note.childCount === 1 ? "child" : "children"}`;
  return `${"  ".repeat(note.depth ?? 0)}- ${noteLink(note.id)} ${mark}${singleLine(note.preview)} (${location}${children})`;
}

function previewResult(result: Static<typeof previews>, all = false) {
  const continuation = result.next === undefined ? "" : `\nContinue with cursor=${result.next}.`;
  return toolResult(
    `Notes (revision ${result.revision}):\n${result.matches.map((note) => row(note, all)).join("\n") || "No matching notes."}${continuation}`,
    result,
  );
}

export const notesTool = withToolPromptMeta(
  defineTool({
    name: "notes",
    description:
      "List or search shared Notes for previews. Read a full note with read(path=eevee:n-1). Change Notes only when asked. Mention a Ticket with @t-1 to link it without starting work.",
    parameters: obj({
      action: StringEnum(["list", "search", "add", "edit", "remove"] as const, {
        description: "List a container, search all notes, add a note, edit or remove a note by ID.",
      }),
      id: opt(id),
      depth,
      cursor,
      query,
      expectedRevision,
      text: opt(text),
      ...patch,
      recursive,
    }),
    structuredOutputSchema: union([previews, EditNoteResponseSchema]),
    execute: async (args, api, context) => {
      const parsed = validateWithSchema(inputSchema, args);
      if (!parsed.ok)
        return toolErrorResult(
          "Use only fields for the selected action. Add requires text without id; edit and remove require id.",
        );
      const input = parsed.value;
      try {
        if (input.action === "list") {
          return previewResult(
            await listNotes(
              api,
              {
                in: input.in === "root" ? null : input.in,
                depth: input.depth,
                cursor: input.cursor,
              },
              context,
            ),
            input.in === undefined,
          );
        }
        if (input.action === "search") {
          if (input.todo === "none")
            return toolErrorResult("todo can be 'todo' or 'done' when searching.");
          return previewResult(
            await searchNotes(
              api,
              { query: input.query, todo: input.todo, cursor: input.cursor },
              context,
            ),
          );
        }
        const result = await editNote(
          api,
          {
            expectedRevision: input.expectedRevision,
            id: input.action === "add" ? undefined : input.id,
            ...(input.action === "remove"
              ? { remove: true, recursive: input.recursive }
              : {
                  text: input.text,
                  in: input.in === "root" ? null : input.in,
                  after:
                    input.after === undefined
                      ? undefined
                      : input.after === "first"
                        ? null
                        : NoteId.parse(input.after),
                  todo: input.todo === "none" ? null : input.todo,
                }),
          },
          context,
        );
        return toolResult(
          `${past[input.action]} ${noteLink(result.id)} (revision ${result.revision}).`,
          result,
        );
      } catch (error) {
        return projectToolError(error, api, context);
      }
    },
  }),
  { promptSnippet: "List, search or edit shared Notes" },
);
