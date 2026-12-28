import type {
  EeveeMessageRef,
  ProjectId,
  TicketId,
  TreePage,
  TreeQuery,
  TreeRow,
  WorkerId,
} from "@eevee/protocol";
import { Calendar, Search, X } from "lucide-react";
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
import { useFindShortcut } from "./find-shortcut.ts";
import { HistoryMarkEditor } from "./history-reader-mark-editor.tsx";
import { HistoryRow, HistoryTurnItem, toolDetailKey } from "./history-reader-row.tsx";
import {
  editMark,
  filterTreeQuery,
  findToolRow,
  formatTreeDate,
  HISTORY_PAGE_LIMIT,
  type HistoryRequest,
  historyDayViews,
  latestQuery,
  type MarkDraft,
  moveTreeSelection,
  pageQuery,
  requestToQuery,
  toggleReference,
  treeFocus,
  treeRowKey,
  treeSelection,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import type { MessageFocus } from "./quote.ts";
import { useRouterConversation } from "./router-conversation.tsx";
import { Empty, ErrorLine, Loading } from "./ui.tsx";

export type { HistoryRequest } from "./history-tree-core.ts";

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

function HistoryUpdates({ page, refresh }: { page: TreePage; refresh: () => void }) {
  const { t } = useI18n();
  const { view } = useRouterConversation();
  const latest = view?.entries.at(-1)?.id;
  const [seen, setSeen] = useState({ page, latest });
  if (seen.page !== page || (!seen.latest && latest)) setSeen({ page, latest });
  if (!latest || !seen.latest || latest <= seen.latest) return null;
  return (
    <button type="button" className="history-update" onClick={refresh}>
      {t("Refresh history")}
    </button>
  );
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
  const scope = useRef<HTMLElement>(null);
  useFindShortcut(scope, !hidden, () => {
    searchRef.current?.focus({ preventScroll: true });
    searchRef.current?.select();
  });
  const dateBoxRef = useRef<HTMLDivElement>(null);
  const topOnLoad = useRef(false);
  const firstRequest = useRef(true);
  const liveScrollTop = useRef(0);
  const heightBeforeRefresh = useRef<number | undefined>(undefined);
  const lastFilterMode = useRef<TreeQuery["mode"]>(
    request?.mode && request.mode !== "all" ? request.mode : "dialogue",
  );

  const [text, setText] = useState(() => request?.search ?? "");
  const [query, setQuery] = useState<TreeQuery>(() => requestToQuery(request ?? {}));
  const [anchor, setAnchor] = useState<Anchor | undefined>(() => anchorOf(request));
  const [pending, setPending] = useState<PendingLocate | undefined>(() => pendingOf(request));
  const [reveal, setReveal] = useState<Reveal>();
  const [missing, setMissing] = useState<{
    entryId?: number;
    toolCallId?: string;
  }>();
  const [draft, setDraft] = useState<MarkDraft>();
  const [openToolDetails, setOpenToolDetails] = useState<ReadonlySet<string>>(() => new Set());
  const [dateOpen, setDateOpen] = useState(false);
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

  const silentRefresh = useCallback(() => {
    heightBeforeRefresh.current = scrollRef.current?.scrollHeight;
    setRevision((count) => count + 1);
  }, []);

  useLayoutEffect(() => {
    if (hidden || !scrollRef.current) return;
    scrollRef.current.scrollTop = liveScrollTop.current;
  }, [hidden]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container || !page) return;
    if (heightBeforeRefresh.current !== undefined) {
      const delta = container.scrollHeight - heightBeforeRefresh.current;
      heightBeforeRefresh.current = undefined;
      if (delta > 0 && container.scrollTop > 0) container.scrollTop += delta;
      liveScrollTop.current = container.scrollTop;
      return;
    }
    if (!topOnLoad.current) return;
    topOnLoad.current = false;
    container.scrollTop = 0;
    liveScrollTop.current = 0;
  }, [page]);

  useEffect(() => {
    if (text.trim() === (query.query ?? "")) return;
    const timer = window.setTimeout(() => {
      setQuery((current) => latestQuery(current, text.trim()));
      setAnchor(undefined);
      setMissing(undefined);
      setReveal(undefined);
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
    const nextPending = pendingOf(request);
    setQuery(requestToQuery(request));
    setText(request.search ?? "");
    setAnchor(anchorOf(request));
    setPending(nextPending);
    setMissing(undefined);
    setReveal(undefined);
    setDateOpen(false);
    if (request.mode && request.mode !== "all") lastFilterMode.current = request.mode;
    topOnLoad.current = !nextPending;
    if (!nextPending) searchRef.current?.focus({ preventScroll: true });
  }, [request]);

  useEffect(() => {
    if (!page || !pending) return;
    const pageRows = page.rows;
    let found = false;
    const callId = pending.toolCallId;
    if (callId !== undefined) {
      const match = findToolRow(pageRows, callId, pending.around);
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
    if (callId === undefined && pending.around !== undefined) {
      const target = pageRows.find((row) => row.entryId === pending.around);
      if (target) {
        found = true;
        setAnchor(rowAnchor(target));
        setReveal({ entryId: target.entryId });
      }
    }
    const missingEntryId = pending.around ?? pending.editEntryId;
    setMissing(
      found
        ? undefined
        : {
            ...(missingEntryId !== undefined ? { entryId: missingEntryId } : {}),
            ...(callId !== undefined ? { toolCallId: callId } : {}),
          },
    );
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

  useEffect(() => {
    if (!dateOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!dateBoxRef.current?.contains(event.target as Node)) setDateOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [dateOpen]);

  function goPage(next: TreeQuery) {
    setQuery({ ...next, limit: HISTORY_PAGE_LIMIT });
    setAnchor(anchorOf(next));
    setMissing(undefined);
    setReveal(undefined);
    topOnLoad.current = true;
  }

  function applyFilter(nextMode: TreeQuery["mode"], nextDate: string | undefined) {
    if (nextMode !== "all") lastFilterMode.current = nextMode;
    setQuery(filterTreeQuery(query, nextMode, nextDate, text, anchor?.entryId));
    setMissing(undefined);
    if (anchor) setReveal({ entryId: anchor.entryId });
  }

  function toggleFullRecord() {
    if (query.mode === "all") {
      applyFilter(
        lastFilterMode.current === "all" ? "dialogue" : lastFilterMode.current,
        query.date,
      );
      return;
    }
    applyFilter("all", query.date);
  }

  const cancelEdit = useCallback(() => {
    if (action.busy) return;
    action.clear();
    setDraft(undefined);
  }, [action]);

  useEscapeLayer(!hidden && draft !== undefined, cancelEdit);
  useEscapeLayer(!hidden && dateOpen, () => setDateOpen(false));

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
      silentRefresh();
    });
  }

  function openOriginal(row: TreeRow) {
    if (!page) return;
    openMessage(treeFocus(row, page.conversationId));
  }

  function toggleLink(row: TreeRow) {
    if (draft && !action.busy) setDraft(toggleReference(draft, row));
  }

  function showMissingInFullRecord() {
    if (!missing) return;
    const entryId = missing.entryId;
    goPage({
      mode: "all",
      limit: HISTORY_PAGE_LIMIT,
      ...(query.query ? { query: query.query } : {}),
      ...(entryId !== undefined ? { around: entryId } : {}),
    });
    setPending({
      ...(entryId !== undefined ? { around: entryId } : {}),
      ...(missing.toolCallId !== undefined ? { toolCallId: missing.toolCallId } : {}),
    });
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
      const next = moveTreeSelection(visualRows, selected, event.key === "ArrowDown" ? 1 : -1);
      if (!next) return;
      setAnchor(rowAnchor(next));
      const node = scrollRef.current?.querySelector<HTMLElement>(
        `[data-row-key="${treeRowKey(next)}"]`,
      );
      if (!searching)
        node?.querySelector<HTMLElement>(".history-main")?.focus({ preventScroll: true });
      node?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (searching && event.key === "Enter" && selected) {
      event.preventDefault();
      if (draft) toggleLink(selected);
      else openOriginal(selected);
    }
  }

  const dayViews = historyDayViews(page?.rows ?? [], query);
  const visualRows = dayViews.flatMap((view) => view.ordered);
  const selected = treeSelection(visualRows, anchor?.entryId, anchor?.workerId);
  const conversationId = page?.conversationId ?? 1;
  const selectedKey = selected ? treeRowKey(selected) : undefined;

  const sharedEntryProps = {
    projectId,
    conversationId,
    mode: query.mode,
    queryText: query.query ?? "",
    draft,
    openToolDetails,
    onToggleToolDetail: (row: TreeRow, callId: string) => {
      const dKey = toolDetailKey(row, callId);
      setOpenToolDetails((prev) => {
        const next = new Set(prev);
        if (!next.delete(dKey)) next.add(dKey);
        return next;
      });
    },
    onSelect: (next: TreeRow) => setAnchor(rowAnchor(next)),
    onEdit: (next: TreeRow) => {
      action.clear();
      setDraft(editMark(next));
    },
    onLink: toggleLink,
    openTicket,
    openMessage,
  };

  return (
    <section
      ref={scope}
      className="history-tree"
      hidden={hidden}
      aria-label={t("Conversation history")}
      onKeyDown={keyDown}
    >
      <div className="history-head">
        <div className="history-search-row">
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
          {page && !page.newer && !draft && !hidden && (
            <HistoryUpdates page={page} refresh={() => goPage(latestQuery(query))} />
          )}
          <div ref={dateBoxRef} className="history-date">
            <button
              type="button"
              className="history-date-trigger"
              data-active={query.date ? true : undefined}
              aria-label={t("Filter by date")}
              title={t("Filter by date")}
              aria-expanded={dateOpen}
              onClick={() => setDateOpen(!dateOpen)}
            >
              <Calendar aria-hidden="true" />
              {query.date && <span>{formatTreeDate(query.date, locale)}</span>}
            </button>
            {query.date && (
              <button
                type="button"
                className="icon history-date-clear"
                aria-label={t("Clear date filter")}
                title={t("Clear date filter")}
                onClick={() => applyFilter(query.mode, undefined)}
              >
                <X aria-hidden="true" />
              </button>
            )}
            {dateOpen && (
              <fieldset className="history-date-popover" aria-label={t("Filter by date")}>
                <input
                  type="date"
                  aria-label={t("Filter by date")}
                  value={query.date?.length === 10 ? query.date : ""}
                  onChange={(event) => {
                    applyFilter(query.mode, event.target.value || undefined);
                    setDateOpen(false);
                  }}
                />
                <input
                  type="month"
                  aria-label={t("Filter by month")}
                  value={query.date?.length === 7 ? query.date : ""}
                  onChange={(event) => {
                    applyFilter(query.mode, event.target.value || undefined);
                    setDateOpen(false);
                  }}
                />
              </fieldset>
            )}
          </div>
        </div>
        <div className="history-filters">
          <div className="history-modes">
            <button
              type="button"
              aria-pressed={query.mode === "user"}
              onClick={() => applyFilter(query.mode === "user" ? "dialogue" : "user", query.date)}
            >
              {t("My messages")}
            </button>
            <button
              type="button"
              aria-pressed={query.mode === "marked"}
              onClick={() =>
                applyFilter(query.mode === "marked" ? "dialogue" : "marked", query.date)
              }
            >
              {t("Marked")}
            </button>
          </div>
          <button
            type="button"
            className="history-scope"
            aria-pressed={query.mode === "all"}
            onClick={toggleFullRecord}
          >
            {t("Full record")}
          </button>
        </div>
      </div>
      <ErrorLine message={error} />
      <div
        ref={scrollRef}
        className="history-results scroll"
        onScroll={(event) => {
          liveScrollTop.current = event.currentTarget.scrollTop;
        }}
      >
        <div className="history-measure">
          {page?.newer && (
            <div className="history-pager history-pager-top">
              {page.rows.length > 0 && (
                <button type="button" onClick={() => goPage(pageQuery(query, page, "newer"))}>
                  {t("Newer")}
                </button>
              )}
              <button type="button" onClick={() => goPage(latestQuery(query))}>
                {t("Jump to latest")}
              </button>
            </div>
          )}
          {missing && (
            <p className="history-missing" role="status">
              {t("This message is no longer available.")}
              {query.mode !== "all" && (
                <button type="button" onClick={showMissingInFullRecord}>
                  {t("Full record")}
                </button>
              )}
            </p>
          )}
          {!page && !error && <Loading />}
          {page && !page.rows.length && <Empty>{t("No matching history.")}</Empty>}
          {dayViews.map(({ date, turns, flat }) => (
            <section key={date} className="history-day-group">
              <h2 className="history-day">
                {new Date(`${date}T00:00:00`).toLocaleDateString(locale, {
                  year: "numeric",
                  month: "short",
                  day: "numeric",
                })}
                <span className="history-day-weekday">
                  {" · "}
                  {new Date(`${date}T00:00:00`).toLocaleDateString(locale, { weekday: "short" })}
                </span>
              </h2>
              <ol className="history-list">
                {turns
                  ? turns.map((turn) => (
                      <HistoryTurnItem
                        key={turn.key}
                        turn={turn}
                        selectedKey={selectedKey}
                        {...sharedEntryProps}
                      />
                    ))
                  : flat?.map(({ row, key }) => (
                      <HistoryRow
                        key={key}
                        row={row}
                        active={selected === row}
                        {...sharedEntryProps}
                      />
                    ))}
              </ol>
            </section>
          ))}
          {page?.older && page.rows.length > 0 && (
            <div className="history-pager">
              <button type="button" onClick={() => goPage(pageQuery(query, page, "older"))}>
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
