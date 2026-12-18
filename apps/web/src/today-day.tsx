import type { NodeId, ProjectId, TicketId, TicketSummary } from "@eevee/protocol";
import { ArrowLeft, ChevronRight } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api, errorMessage, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { Quote } from "./quote.ts";
import { showToast } from "./toast.tsx";
import type { EditableNode, TodayNotebook } from "./today-editor.ts";
import { TodayLine } from "./today-line.tsx";
import {
  formatDay,
  indentPlacement,
  nextLine,
  outdentPlacement,
  todayPath,
  todayRows,
  todaySubtreeRows,
} from "./today-tree.ts";
import { Empty, ErrorLine } from "./ui.tsx";

export type TodayFocus = { date: string; nodeId: NodeId };

type DayProps = {
  notebook: TodayNotebook;
  projectId: ProjectId;
  date: string;
  today: string;
  revision: number;
  open: boolean;
  capture?: boolean;
  focusId?: NodeId;
  excerpt?: string;
  zoom: (focus?: TodayFocus) => void;
  tickets: readonly TicketSummary[];
  openTicket: (id: TicketId) => void;
  quote: Quote;
};

export const TodayDay = memo(function TodayDay({
  notebook,
  projectId,
  date,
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
}: DayProps) {
  const { t, locale } = useI18n();
  const list = useRef<HTMLUListElement>(null);
  const nextFocus = useRef<{ id: string; at: number } | null>(null);
  const [editor] = useState(() => notebook.open(date));
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const load = useCallback(
    (signal: AbortSignal) => api.getTodayPage(projectId, date, signal),
    [projectId, date],
  );
  const [retry, setRetry] = useState(0);
  const query = useQuery(load, revision + retry, open && state.revision < revision);
  useEffect(() => {
    if (!open) return;
    return () => {
      if (!editor.getSnapshot().dirty) return;
      void editor.flush().then(() => {
        if (editor.getSnapshot().dirty) showToast("Unsaved changes in Today: {message}", date);
      });
    };
  }, [open, editor, date]);
  useEffect(() => {
    if (query.data) editor.receive(query.data.page);
  }, [editor, query.data]);
  const loaded = state.revision >= 0;
  const { nodes, nextId } = state;
  const path = focusId ? todayPath(nodes, editor.keyOf(focusId)) : [];
  const focused = path.at(-1);
  useEffect(() => {
    if (loaded && focusId && !focused) {
      showToast("Quoted source is unavailable", date);
      zoom();
    }
  }, [focusId, focused, loaded, zoom, date]);
  const verified = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (excerpt && focused && verified.current !== excerpt) {
      verified.current = excerpt;
      if (!focused.text.includes(excerpt)) showToast("Source changed since this annotation.");
    }
  }, [focused, excerpt]);
  useEffect(() => {
    if (capture && loaded)
      list.current?.querySelector<HTMLTextAreaElement>(".today-tail textarea")?.focus();
  }, [capture, loaded]);
  useLayoutEffect(() => {
    const target = nextFocus.current;
    if (!target) return;
    nextFocus.current = null;
    const input = list.current?.querySelector<HTMLTextAreaElement>(
      `textarea[name="today-${target.id}"]`,
    );
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(target.at, target.at);
    input.scrollIntoView({ block: "nearest" });
  });
  if (!loaded)
    return query.error ? (
      <div className="today-error" role="alert">
        {query.error}
        <button type="button" className="button" onClick={() => setRetry((count) => count + 1)}>
          {t("Retry")}
        </button>
      </div>
    ) : (
      <Empty>{t("Loading…")}</Empty>
    );

  const rows = focused ? todaySubtreeRows(nodes, focused.id) : todayRows(nodes);
  const tail: EditableNode = { id: nextId, text: "", parentId: focused?.id };
  const outline = [...nodes, tail];
  const last = rows.at(-1)?.node;
  if (!last || last.text || editor.isSaved(last.id))
    rows.push({ node: tail, depth: 0, childCount: 0 });

  function split(node: EditableNode, start: number, end: number) {
    const line = nextLine(nodes, node, start, end);
    if (!line) return;
    if (line.before !== node.text) editor.change(node.id, { text: line.before });
    nextFocus.current = { id: nextId, at: 0 };
    editor.change(nextId, line.insert);
    void editor.flush();
  }

  return (
    <>
      {focused && (
        <nav className="today-focus" aria-label={t("Focused line")}>
          <button type="button" onClick={() => zoom()}>
            <ArrowLeft /> {formatDay(date, locale, { today })}
          </button>
          {path.slice(0, -1).map((node) => (
            <button
              type="button"
              key={node.id}
              onClick={() => zoom({ date, nodeId: editor.idOf(node.id) })}
            >
              <ChevronRight />
              <span className="truncate">{node.text}</span>
            </button>
          ))}
          <h2>{focused.text}</h2>
        </nav>
      )}
      <ErrorLine message={query.error} />
      {state.error !== undefined && (
        <div className="today-error" role="alert">
          {errorMessage(state.error)}
          <button className="button" type="button" onClick={() => void editor.flush()}>
            {t("Retry")}
          </button>
        </div>
      )}
      <ul className="today-outline" ref={list}>
        {rows.map(({ node, depth, childCount }, index) => (
          <TodayLine
            key={node.id}
            node={node}
            depth={depth}
            childrenCount={childCount}
            tail={node === tail}
            empty={rows.length === 1}
            editor={editor}
            tickets={tickets}
            openTicket={openTicket}
            moveTo={date < today ? today : undefined}
            quote={() => quote(node.text, { kind: "today", date, nodeId: editor.idOf(node.id) })}
            zoom={() => zoom({ date, nodeId: editor.idOf(node.id) })}
            indent={() => indentPlacement(outline, node.id)}
            outdent={() =>
              node.parentId !== focused?.id ? outdentPlacement(outline, node.id) : undefined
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
