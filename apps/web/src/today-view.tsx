import type { EditTodayRequest, TicketSummary, TodayNode, TodayPage } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { ChevronRight, KanbanSquare, Plus, Send, Trash2 } from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { TicketStatusChip } from "./board-shared.tsx";
import { useI18n } from "./i18n.tsx";
import { showToast } from "./toast.tsx";
import { openTodoCount, todayMentions, todayRows, todayTextConflict } from "./today-tree.ts";
import { Empty, ErrorLine } from "./ui.tsx";

function TodayText({
  node,
  disabled,
  save,
}: {
  node: TodayNode;
  disabled: boolean;
  save: (text: string) => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState(node.text);
  const [base, setBase] = useState(node.text);
  const [conflict, setConflict] = useState<string>();
  if (node.text !== base) {
    const outcome = todayTextConflict(base, text, node.text);
    setBase(node.text);
    if (outcome === "adopt") {
      setText(node.text);
      setConflict(undefined);
    } else if (outcome === "conflict") {
      setConflict(node.text);
    }
  }
  const commit = () => {
    if (conflict !== undefined) return;
    const next = text.trim();
    if (!next) setText(node.text);
    else if (next !== node.text) save(next);
  };
  return (
    <span className="today-text-wrap">
      <input
        className="today-text"
        name={`today-${node.id}`}
        aria-label={t("Note text")}
        value={text}
        disabled={disabled}
        data-done={node.todo === "done" || undefined}
        data-conflict={conflict !== undefined || undefined}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            event.preventDefault();
            setText(node.text);
            setConflict(undefined);
          }
        }}
      />
      {conflict !== undefined && (
        <span className="today-conflict" role="status">
          <span>{t("This line just changed elsewhere")}</span>
          <button
            type="button"
            className="transcript-action"
            onClick={() => {
              setText(conflict);
              setConflict(undefined);
            }}
          >
            {t("Use Router's version")}
          </button>
          <button
            type="button"
            className="transcript-action"
            onClick={() => {
              setConflict(undefined);
              const next = text.trim();
              if (next && next !== node.text) save(next);
            }}
          >
            {t("Keep mine")}
          </button>
        </span>
      )}
    </span>
  );
}

function TodayMentions({
  text,
  tickets,
  openTicket,
}: {
  text: string;
  tickets: readonly TicketSummary[];
  openTicket?: (ticketId: string) => void;
}) {
  const ids = todayMentions(text);
  if (!ids.length) return null;
  return (
    <span className="today-mentions">
      {ids.map((id) => {
        const ticket = tickets.find((item) => item.id === id);
        if (!ticket) return null;
        return (
          <button
            key={id}
            type="button"
            className="today-mention"
            title={ticket.title}
            disabled={!openTicket}
            onClick={() => openTicket?.(id)}
          >
            <span className="truncate">{ticket.title}</span>
            <TicketStatusChip status={ticket.status} />
          </button>
        );
      })}
    </span>
  );
}

const NO_TICKETS: readonly TicketSummary[] = [];

export const TodayView = memo(function TodayView({
  projectId,
  date,
  revision = 0,
  tickets = NO_TICKETS,
  openTicket,
}: {
  projectId: string;
  date: string;
  revision?: number;
  tickets?: readonly TicketSummary[];
  openTicket?: (ticketId: string) => void;
}) {
  const { t } = useI18n();
  const [reload, setReload] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => api.getTodayPage(projectId, date, signal),
    [projectId, date],
  );
  const query = useQuery(load, revision + reload, true);
  const [page, setPage] = useState<TodayPage>();
  const [draft, setDraft] = useState("");
  const action = useAction();

  useEffect(() => {
    const next = query.data?.page;
    if (!next) return;
    setPage((current) =>
      !current || current.date !== next.date || next.revision >= current.revision ? next : current,
    );
  }, [query.data]);

  const edit = useCallback(
    (input: EditTodayRequest, after?: () => void) => {
      void action.run(async () => {
        try {
          const result = await api.editTodayPage(projectId, date, {
            ...input,
            ...(page ? { expectedRevision: page.revision } : {}),
          });
          setPage(result.page);
          after?.();
        } catch (error) {
          if (error instanceof EeveeApiError && error.status === 409)
            setReload((value) => value + 1);
          throw error;
        }
      });
    },
    [action, projectId, date, page],
  );

  const convert = useCallback(
    (nodeId: string, send: boolean) => {
      void action.run(async () => {
        try {
          const result = await api.convertTodayNode(projectId, date, {
            nodeId,
            ...(send ? { send: true } : {}),
            ...(page ? { expectedRevision: page.revision } : {}),
          });
          setPage(result.page);
          showToast("Converted to ticket");
        } catch (error) {
          if (error instanceof EeveeApiError && error.status === 409)
            setReload((value) => value + 1);
          throw error;
        }
      });
    },
    [action, projectId, date, page],
  );

  const shown = page?.date === date ? page : undefined;
  const rows = shown ? todayRows(shown.nodes) : [];
  const open = shown ? openTodoCount(shown.nodes) : 0;

  return (
    <section className="today-view scroll" aria-label={t("Today {date}", { date })}>
      <header className="today-header">
        <h2>{date}</h2>
        {open > 0 && (
          <span className="text-muted">{t("{count} open to-dos", { count: open })}</span>
        )}
      </header>
      <ErrorLine message={action.error || query.error} />
      {!shown ? (
        <Empty>{t("Loading…")}</Empty>
      ) : !rows.length ? (
        <Empty>{t("Nothing here yet. Add a line below.")}</Empty>
      ) : (
        <ul className="today-outline">
          {rows.map(({ node, depth, childCount }) => (
            <li
              key={node.id}
              className="today-row"
              style={{ paddingInlineStart: `${depth * 1.25}rem` }}
            >
              {childCount > 0 ? (
                <button
                  type="button"
                  className="icon today-fold"
                  aria-expanded={!node.folded}
                  aria-label={t(node.folded ? "Expand" : "Collapse")}
                  title={t(node.folded ? "Expand" : "Collapse")}
                  disabled={action.busy}
                  onClick={() => edit({ nodeId: node.id, folded: !node.folded })}
                >
                  <ChevronRight className={node.folded ? "" : "rotate-90"} />
                </button>
              ) : (
                <span className="today-bullet" aria-hidden="true" />
              )}
              {node.todo !== undefined && (
                <input
                  type="checkbox"
                  aria-label={t("Done")}
                  checked={node.todo === "done"}
                  disabled={action.busy}
                  onChange={(event) =>
                    edit({ nodeId: node.id, todo: event.target.checked ? "done" : "todo" })
                  }
                />
              )}
              <TodayText
                node={node}
                disabled={action.busy}
                save={(text) => edit({ nodeId: node.id, text })}
              />
              <TodayMentions text={node.text} tickets={tickets} openTicket={openTicket} />
              {!todayMentions(node.text).length && (
                <>
                  <button
                    type="button"
                    className="icon today-convert"
                    aria-label={t("Convert to ticket")}
                    title={t("Convert to ticket")}
                    disabled={action.busy}
                    onClick={() => convert(node.id, false)}
                  >
                    <KanbanSquare />
                  </button>
                  <button
                    type="button"
                    className="icon today-convert"
                    aria-label={t("Convert and send")}
                    title={t("Convert and send")}
                    disabled={action.busy}
                    onClick={() => convert(node.id, true)}
                  >
                    <Send />
                  </button>
                </>
              )}
              <button
                type="button"
                className="icon today-remove"
                aria-label={t("Remove line")}
                title={t("Remove line")}
                disabled={action.busy}
                onClick={() => edit({ nodeId: node.id, remove: true, recursive: true })}
              >
                <Trash2 />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="today-add"
        onSubmit={(event) => {
          event.preventDefault();
          if (!draft.trim() || action.busy) return;
          edit({ text: draft }, () => setDraft(""));
        }}
      >
        <textarea
          name="todayDraft"
          aria-label={t("Add to Today")}
          placeholder={t("Add a line; use - [ ] for a to-do…")}
          rows={2}
          value={draft}
          disabled={action.busy || !shown}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button
          type="submit"
          className="icon primary"
          aria-label={t("Add to Today")}
          title={t("Add to Today")}
          disabled={action.busy || !draft.trim()}
        >
          <Plus />
        </button>
      </form>
    </section>
  );
});
