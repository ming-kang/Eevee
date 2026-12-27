import type {
  EeveeMessageRef,
  ProjectId,
  TicketId,
  TreeQuery,
  TreeRow,
  WorkerId,
} from "@eevee/protocol";
import { RefreshCw, Search, X } from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery } from "./api.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { HistoryMarkEditor } from "./history-reader-mark-editor.tsx";
import { HistoryRow, toolDetailKey } from "./history-reader-row.tsx";
import {
  editMark,
  findToolRow,
  HISTORY_PAGE_LIMIT,
  type HistoryRequest,
  latestQuery,
  type MarkDraft,
  moveTreeSelection,
  pageQuery,
  requestToQuery,
  toggleReference,
  treeDays,
  treeFocus,
  treeRowKey,
  treeSelection,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import type { MessageFocus } from "./quote.ts";
import { Empty, ErrorLine, Loading } from "./ui.tsx";

export type { HistoryRequest } from "./history-tree-core.ts";

const modes = [
  ["dialogue", "Conversation"],
  ["user", "My messages"],
  ["marked", "Marked"],
  ["all", "Full record"],
] as const;

export type HistoryTreeProps = {
  projectId: ProjectId;
  request?: HistoryRequest;
  hidden: boolean;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
  openTicket: (id: TicketId, workerId?: WorkerId) => void;
};

type Anchor = Pick<TreeRow, "entryId"> & Partial<Pick<TreeRow, "workerId">>;
type PendingLocate = Pick<HistoryRequest, "around" | "toolCallId" | "editEntryId">;
type Reveal = { entryId: number; toolKey?: string };

function anchorOf(request?: HistoryRequest): Anchor | undefined {
  const entryId = request?.around ?? request?.editEntryId;
  return entryId !== undefined ? { entryId } : undefined;
}

function pendingOf(request?: HistoryRequest): PendingLocate | undefined {
  if (!request) return undefined;
  const { around, toolCallId, editEntryId } = request;
  return around !== undefined || toolCallId !== undefined || editEntryId !== undefined
    ? { around, toolCallId, editEntryId }
    : undefined;
}

function rowAnchor(row: TreeRow): Anchor {
  return {
    entryId: row.entryId,
    ...(row.workerId !== undefined ? { workerId: row.workerId } : {}),
  };
}

export default function HistoryTree({
  projectId,
  request,
  hidden,
  openMessage,
  openTicket,
}: HistoryTreeProps) {
  const { t, locale } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const topOnLoad = useRef(false);
  const firstRequest = useRef(true);

  const [text, setText] = useState(() => request?.search ?? "");
  const [query, setQuery] = useState<TreeQuery>(() => requestToQuery(request ?? {}));
  const [anchor, setAnchor] = useState<Anchor | undefined>(() => anchorOf(request));
  const [pending, setPending] = useState<PendingLocate | undefined>(() => pendingOf(request));
  const [reveal, setReveal] = useState<Reveal>();
  const [missingTarget, setMissingTarget] = useState(false);
  const [draft, setDraft] = useState<MarkDraft>();
  const [openToolDetails, setOpenToolDetails] = useState<ReadonlySet<string>>(() => new Set());
  const [revision, setRevision] = useState(0);
  const action = useAction();

  const { data: page, error } = useQuery(
    useCallback(
      (signal: AbortSignal) =>
        api.getRouterTree(projectId, { ...query, limit: HISTORY_PAGE_LIMIT }, signal),
      [projectId, query],
    ),
    revision,
    !hidden,
  );

  const rows: TreeRow[] = page?.rows ?? [];
  const days = treeDays(rows);
  const selected = treeSelection(rows, anchor?.entryId, anchor?.workerId);

  useLayoutEffect(() => {
    if (!page || !topOnLoad.current) return;
    topOnLoad.current = false;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [page]);

  useEffect(() => {
    if (text.trim() === (query.query ?? "")) return;
    const timer = window.setTimeout(() => {
      setQuery((current) => ({
        mode: current.mode,
        limit: HISTORY_PAGE_LIMIT,
        ...(current.date ? { date: current.date } : {}),
        ...(text.trim() ? { query: text.trim() } : {}),
      }));
      setAnchor(undefined);
      topOnLoad.current = true;
    }, 180);
    return () => window.clearTimeout(timer);
  }, [text, query.query]);

  useEffect(() => {
    if (firstRequest.current) {
      firstRequest.current = false;
      return;
    }
    if (!request) return;
    setQuery(requestToQuery(request));
    setText(request.search ?? "");
    setAnchor(anchorOf(request));
    setPending(pendingOf(request));
    setMissingTarget(false);
    setReveal(undefined);
    topOnLoad.current = true;
    if (!pendingOf(request)) searchRef.current?.focus({ preventScroll: true });
  }, [request]);

  useEffect(() => {
    if (!page || !pending) return;
    const pageRows = page.rows;
    let found = false;
    const callId = pending.toolCallId;
    if (callId !== undefined) {
      const match = findToolRow(pageRows, callId);
      if (match) {
        found = true;
        const dKey = toolDetailKey(match, callId);
        setOpenToolDetails((prev) => new Set(prev).add(dKey));
        setAnchor(rowAnchor(match));
        setReveal({ entryId: match.entryId, toolKey: dKey });
      }
    }
    if (pending.editEntryId !== undefined) {
      const target = pageRows.find((row) => row.entryId === pending.editEntryId);
      if (target) {
        found = true;
        setDraft((current) =>
          current?.target.entryId === target.entryId ? current : editMark(target),
        );
        setAnchor(rowAnchor(target));
        setReveal({ entryId: target.entryId });
      }
    }
    if (!pending.toolCallId && pending.around !== undefined) {
      const target = pageRows.find((row) => row.entryId === pending.around);
      if (target) {
        found = true;
        setAnchor(rowAnchor(target));
        setReveal({ entryId: target.entryId });
      }
    }
    setMissingTarget(!found);
    setPending(undefined);
  }, [page, pending]);

  useLayoutEffect(() => {
    if (!page || !reveal || !scrollRef.current) return;
    const container = scrollRef.current;
    const nodes = container.querySelectorAll<HTMLElement>("[data-entry-id], [data-tool-key]");
    let fallback: HTMLElement | undefined;
    for (const node of nodes) {
      if (reveal.toolKey && node.dataset.toolKey === reveal.toolKey) {
        node.scrollIntoView({ block: "center" });
        setReveal(undefined);
        return;
      }
      if (!fallback && node.dataset.entryId === String(reveal.entryId)) fallback = node;
    }
    if (fallback) {
      fallback.scrollIntoView({ block: "center" });
      setReveal(undefined);
    }
  }, [page, reveal]);

  function navigate(next: TreeQuery) {
    setQuery({ ...next, limit: HISTORY_PAGE_LIMIT });
    setAnchor(anchorOf(next));
    setMissingTarget(false);
    topOnLoad.current = true;
  }

  const cancelEdit = useCallback(() => {
    if (action.busy) return;
    action.clear();
    setDraft(undefined);
  }, [action]);

  useEscapeLayer(!hidden && draft !== undefined, cancelEdit);

  function save(mark: MarkDraft, remove = false) {
    void action.run(async () => {
      const {
        target: { entryId },
        text: note,
        references,
      } = mark;
      await api.markRouterMessage(
        projectId,
        remove ? { entryId, remove } : { entryId, text: note, references },
      );
      setDraft(undefined);
      setPending(undefined);
      setRevision((count) => count + 1);
    });
  }

  function choose(row: TreeRow) {
    setAnchor(rowAnchor(row));
    if (draft) {
      if (!action.busy) setDraft(toggleReference(draft, row));
      return;
    }
    if (!page) return;
    if (row.source === "dispatch" && row.ticketId) openTicket(row.ticketId, row.workerId);
    else openMessage(treeFocus(row, page.conversationId));
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    const searching = target === searchRef.current;
    if (!searching && !target.classList.contains("history-main")) return;

    if (event.key === "Escape") {
      if (searching && text) {
        event.preventDefault();
        event.stopPropagation();
        setText("");
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = moveTreeSelection(rows, selected, event.key === "ArrowDown" ? 1 : -1);
      if (!next) return;
      setAnchor(rowAnchor(next));
      const row = scrollRef.current?.querySelector<HTMLElement>(
        `[data-row-key="${treeRowKey(next)}"]`,
      );
      if (!searching)
        row?.querySelector<HTMLElement>(".history-main")?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (searching && event.key === "Enter" && selected) {
      event.preventDefault();
      choose(selected);
    }
  }

  const conversationId = page?.conversationId ?? 1;

  return (
    <section
      className="history-tree"
      hidden={hidden}
      aria-label={t("Conversation history")}
      onKeyDown={keyDown}
    >
      <div className="history-head">
        <div className="history-title-row">
          <h1 className="history-title">{t("Conversation history")}</h1>
          <div className="history-search">
            <Search aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              maxLength={256}
              placeholder={t("Search messages and marks")}
              aria-label={t("Search messages and marks")}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            {text && (
              <button
                type="button"
                className="history-search-clear"
                aria-label={t("Clear search")}
                title={t("Clear search")}
                onClick={() => {
                  setText("");
                  searchRef.current?.focus();
                }}
              >
                <X aria-hidden="true" />
              </button>
            )}
          </div>
          <button
            type="button"
            className="icon history-refresh"
            title={t("Refresh history")}
            aria-label={t("Refresh history")}
            onClick={() => setRevision((count) => count + 1)}
          >
            <RefreshCw aria-hidden="true" />
          </button>
        </div>
        <div className="history-filters">
          <div className="history-modes">
            {modes.map(([mode, label]) => (
              <button
                type="button"
                key={mode}
                aria-pressed={query.mode === mode}
                onClick={() => navigate(latestQuery({ ...query, mode }))}
              >
                {t(label)}
              </button>
            ))}
          </div>
          <div className="history-date">
            <input
              type="date"
              aria-label={t("Filter by date")}
              title={t("Filter by date")}
              value={query.date ?? ""}
              onChange={(event) =>
                navigate({
                  mode: query.mode,
                  query: query.query,
                  ...(event.target.value ? { date: event.target.value } : {}),
                })
              }
            />
            {query.date && (
              <button
                type="button"
                className="history-date-clear"
                aria-label={t("Clear date filter")}
                title={t("Clear date filter")}
                onClick={() => navigate({ mode: query.mode, query: query.query })}
              >
                <X aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>
      <ErrorLine message={error} />
      <div ref={scrollRef} className="history-results scroll">
        <div className="history-measure">
          {(page?.newer || query.around !== undefined || query.after !== undefined) && (
            <div className="history-pager history-pager-top">
              {(query.around !== undefined || query.after !== undefined) && (
                <button type="button" onClick={() => navigate(latestQuery(query))}>
                  {t("Jump to latest")}
                </button>
              )}
              {page?.newer && (
                <button
                  type="button"
                  disabled={!page.rows.length}
                  onClick={() => navigate(pageQuery(query, page, "newer"))}
                >
                  {t("Newer")}
                </button>
              )}
            </div>
          )}
          {missingTarget && (
            <p className="history-missing" role="status">
              {t("This message is no longer available.")}
              {query.mode !== "all" && (
                <button
                  type="button"
                  onClick={() =>
                    navigate({
                      mode: "all",
                      ...(anchor ? { around: anchor.entryId } : {}),
                    })
                  }
                >
                  {t("Full record")}
                </button>
              )}
            </p>
          )}
          {!page && !error && <Loading />}
          {page && !page.rows.length && <Empty>{t("No matching history.")}</Empty>}
          {days.map(({ date, items }) => (
            <section key={date} className="history-day-group">
              <h2 className="history-day">
                {new Date(`${date}T00:00`).toLocaleDateString(locale, {
                  year: "numeric",
                  month: "short",
                  day: "numeric",
                })}
                <span className="history-day-weekday">
                  {" · "}
                  {new Date(`${date}T00:00`).toLocaleDateString(locale, { weekday: "short" })}
                </span>
              </h2>
              <ol className="history-list">
                {items.map((row) => {
                  const rKey = treeRowKey(row);
                  return (
                    <HistoryRow
                      key={rKey}
                      projectId={projectId}
                      row={row}
                      rowKey={rKey}
                      conversationId={conversationId}
                      mode={query.mode}
                      queryText={query.query ?? ""}
                      active={selected === row}
                      draft={draft}
                      openToolDetails={openToolDetails}
                      onToggleToolDetail={(callId) => {
                        const dKey = toolDetailKey(row, callId);
                        setOpenToolDetails((prev) => {
                          const next = new Set(prev);
                          if (!next.delete(dKey)) next.add(dKey);
                          return next;
                        });
                      }}
                      onChoose={choose}
                      onSelect={(next) => setAnchor(rowAnchor(next))}
                      onEdit={(next) => {
                        action.clear();
                        setDraft(editMark(next));
                      }}
                      openTicket={openTicket}
                      openMessage={openMessage}
                    />
                  );
                })}
              </ol>
            </section>
          ))}
          {page?.older && page.rows.length > 0 && (
            <div className="history-pager">
              <button type="button" onClick={() => navigate(pageQuery(query, page, "older"))}>
                {t("Older")}
              </button>
            </div>
          )}
        </div>
      </div>
      {draft && (
        <div className="history-mark-dock">
          <HistoryMarkEditor
            draft={draft}
            setDraft={setDraft}
            action={action}
            save={save}
            cancel={cancelEdit}
          />
        </div>
      )}
    </section>
  );
}
