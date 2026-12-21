import type { NoteId, ProjectId, TicketId, TicketSummary } from "@eevee/protocol";
import { ArrowLeft, ChevronRight } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api, errorMessage, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { EditableNode, Notebook } from "./note-editor.ts";
import { NoteLine } from "./note-line.tsx";
import {
  formatDay,
  indentPlacement,
  nextLine,
  noteExcerpt,
  notePath,
  noteRows,
  noteSubtreeRows,
  noteTitle,
  outdentPlacement,
} from "./note-tree.ts";
import type { Quote } from "./quote.ts";
import { showToast } from "./toast.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

type OutlineProps = {
  notebook: Notebook;
  projectId: ProjectId;
  root: string | null;
  today: string;
  revision: number;
  open: boolean;
  capture?: boolean;
  focusId?: NoteId;
  excerpt?: string;
  zoom: (id?: NoteId) => void;
  tickets: readonly TicketSummary[];
  openTicket: (id: TicketId) => void;
  quote: Quote;
};

export const NoteOutlineView = memo(function NoteOutlineView({
  notebook,
  projectId,
  root,
  today,
  revision,
  open,
  capture,
  focusId,
  excerpt,
  zoom,
  tickets,
  openTicket,
  quote,
}: OutlineProps) {
  const { t, locale } = useI18n();
  const list = useRef<HTMLUListElement>(null);
  const nextFocus = useRef<{ id: string; at: number } | null>(null);
  const editor = useMemo(() => notebook.open(root), [notebook, root]);
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const load = useCallback(
    (signal: AbortSignal) => api.getNotes(projectId, root, signal),
    [projectId, root],
  );
  const [retry, setRetry] = useState(0);
  const query = useQuery(
    load,
    revision + retry,
    open && !state.saving && state.revision < revision,
  );
  useEffect(() => {
    if (!open) return;
    return () => {
      if (!editor.getSnapshot().dirty) return;
      void editor.flush().then(() => {
        if (editor.getSnapshot().dirty)
          showToast("Unsaved changes in Notes: {message}", root ?? t("All notes"));
      });
    };
  }, [open, editor, root, t]);
  useEffect(() => {
    if (query.data) editor.receive(query.data);
  }, [editor, query.data]);
  const loaded = state.revision >= 0;
  const { nodes, nextId } = state;
  const path = focusId ? notePath(nodes, editor.keyOf(focusId)) : [];
  const focused = path.at(-1);
  const verified = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (excerpt && focused && verified.current !== excerpt) {
      verified.current = excerpt;
      if (!focused.text.includes(excerpt) && !noteExcerpt(nodes, focused.id).includes(excerpt))
        showToast("Source changed since this annotation.");
    }
  }, [focused, excerpt, nodes]);
  useEffect(() => {
    if (open && capture && loaded)
      list.current?.querySelector<HTMLTextAreaElement>(".note-tail textarea")?.focus();
  }, [open, capture, loaded]);
  useLayoutEffect(() => {
    const target = nextFocus.current;
    if (!target) return;
    nextFocus.current = null;
    const input = list.current?.querySelector<HTMLTextAreaElement>(
      `textarea[name="note-${target.id}"]`,
    );
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(target.at, target.at);
    input.scrollIntoView({ block: "nearest" });
  });
  if (!loaded)
    return query.error ? (
      <div className="note-error" role="alert">
        {query.error}
        <button type="button" className="button" onClick={() => setRetry((count) => count + 1)}>
          {t("Retry")}
        </button>
      </div>
    ) : (
      <Empty>{t("Loading…")}</Empty>
    );

  if (focusId && !focused) return <Empty>{query.error ?? t("Quoted source is unavailable")}</Empty>;
  const rows = focused ? noteSubtreeRows(nodes, focused.id) : noteRows(nodes);
  const tail: EditableNode = { id: nextId, text: "", parentId: focused?.id };
  const outline = [...nodes, tail];
  const last = rows.at(-1)?.node;
  if (!last || last.text || editor.isSaved(last.id))
    rows.push({ node: tail, depth: 0, childCount: 0 });
  if (focused)
    rows.unshift({
      node: focused,
      depth: 0,
      childCount: nodes.filter((node) => node.parentId === focused.id).length,
    });

  function split(node: EditableNode, start: number, end: number) {
    const line = nextLine(nodes, node, start, end);
    if (!line) return;
    nextFocus.current = { id: nextId, at: 0 };
    editor.split(node, line);
    void editor.flush();
  }

  return (
    <>
      {focused && (
        <nav className="note-focus" aria-label={t("Focused note")}>
          <button type="button" onClick={() => zoom()}>
            <ArrowLeft /> {root ? formatDay(root, locale, { today }) : t("All notes")}
          </button>
          {path.slice(0, -1).map((node) => (
            <button type="button" key={node.id} onClick={() => zoom(editor.idOf(node.id))}>
              <ChevronRight />
              <span className="truncate">{noteTitle(node.text)}</span>
            </button>
          ))}
        </nav>
      )}
      <ErrorLine message={query.error} />
      {state.error !== undefined && (
        <div className="note-error" role="alert">
          {errorMessage(state.error)}
          <button className="button" type="button" onClick={() => void editor.flush()}>
            {t("Retry")}
          </button>
        </div>
      )}
      <ul className="note-outline" ref={list}>
        {rows.map(({ node, depth, childCount }, index) => (
          <NoteLine
            key={node.id}
            node={node}
            depth={depth}
            childrenCount={childCount}
            tail={node === tail}
            empty={rows.length === (focused ? 2 : 1)}
            focused={node === focused}
            editor={editor}
            tickets={tickets}
            openTicket={openTicket}
            root={root}
            today={today}
            quote={(subtree) =>
              quote(subtree ? noteExcerpt(nodes, node.id) : node.text, {
                kind: "note",
                id: editor.idOf(node.id),
              })
            }
            zoom={() => zoom(editor.idOf(node.id))}
            indent={() => (node === focused ? undefined : indentPlacement(outline, node.id))}
            outdent={() =>
              node !== focused && node.parentId !== focused?.id
                ? outdentPlacement(outline, node.id)
                : undefined
            }
            split={(start, end) => split(node, start, end)}
            backspace={() => {
              const previous = rows[index - 1]?.node;
              if (previous) nextFocus.current = { id: previous.id, at: previous.text.length };
              editor.remove(node.id);
            }}
          />
        ))}
      </ul>
    </>
  );
});
