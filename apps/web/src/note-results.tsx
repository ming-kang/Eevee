import type { EeveeMessageRef, NoteId, NotePreview, NoteTodo, ProjectId } from "@eevee/protocol";
import { useCallback, useEffect, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { noteTitle } from "./note-tree.ts";
import { Empty, ErrorLine } from "./ui.tsx";

export type BrowseNotes = {
  projectId: ProjectId;
  revision: number;
  visit: (id: NoteId) => void;
};

function Results({ notes, visit }: { notes: readonly NotePreview[]; visit: BrowseNotes["visit"] }) {
  return notes.map((note) => (
    <button key={note.id} className="row" type="button" onClick={() => visit(note.id)}>
      <span className="truncate">
        {note.todo === "done" ? "☑ " : note.todo ? "☐ " : ""}
        {noteTitle(note.preview)}
      </span>
      <small>{note.id}</small>
    </button>
  ));
}

export function NoteBacklinks({
  projectId,
  id,
  revision,
  visit,
  openMessage,
}: BrowseNotes & { id: NoteId; openMessage: (ref: EeveeMessageRef) => void }) {
  const { t } = useI18n();
  const load = useCallback(
    (signal: AbortSignal) => api.getNoteBacklinks(projectId, id, signal),
    [projectId, id],
  );
  const { data, error } = useQuery(load, revision);
  if (error) return <ErrorLine message={error} />;
  if (!data || (!data.messages.length && !data.notes.length)) return null;
  return (
    <aside className="note-results">
      {data.notes.length > 0 && (
        <>
          <h3>{t("Related notes")}</h3>
          <Results notes={data.notes} visit={visit} />
        </>
      )}
      {data.messages.length > 0 && <h3>{t("Related discussions")}</h3>}
      {data.messages.map(({ entryId, preview }) => (
        <button
          type="button"
          className="row"
          key={entryId}
          onClick={() => openMessage({ kind: "message", entryId })}
        >
          <span className="truncate">{noteTitle(preview)}</span>
          <small>m-{entryId}</small>
        </button>
      ))}
    </aside>
  );
}

export function NoteSearch({ projectId, revision, visit }: BrowseNotes) {
  const { t } = useI18n();
  const [value, setValue] = useState("");
  const [query, setQuery] = useState("");
  const [todo, setTodo] = useState<NoteTodo>();
  const [pages, setPages] = useState<number[]>([]);
  const cursor = pages.at(-1);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setPages([]);
      setQuery(value.trim());
    }, 150);
    return () => window.clearTimeout(timer);
  }, [value]);
  const load = useCallback(
    (signal: AbortSignal) =>
      api.searchNotes(projectId, { query: query || undefined, todo, cursor, signal }),
    [projectId, query, todo, cursor],
  );
  const { data, error } = useQuery(load, revision, !!(query || todo));
  const next = data?.next;
  return (
    <section className="note-results">
      <div className="note-filter">
        <input
          type="search"
          placeholder={t("Search notes")}
          aria-label={t("Search notes")}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        {(["todo", "done"] as const).map((state) => (
          <button
            className="button"
            key={state}
            type="button"
            aria-pressed={todo === state}
            onClick={() => {
              setTodo(state === todo ? undefined : state);
              setPages([]);
            }}
          >
            {t(state === "todo" ? "To-dos" : "Done")}
          </button>
        ))}
      </div>
      <ErrorLine message={error} />
      {data && <Results notes={data.matches} visit={visit} />}
      {data && !data.matches.length && <Empty>{t("No matching notes.")}</Empty>}
      <div className="flex justify-between">
        {pages.length > 0 && (
          <button type="button" className="note-more" onClick={() => setPages(pages.slice(0, -1))}>
            {t("Back")}
          </button>
        )}
        {next !== undefined && (
          <button type="button" className="note-more" onClick={() => setPages([...pages, next])}>
            {t("More notes")}
          </button>
        )}
      </div>
    </section>
  );
}
