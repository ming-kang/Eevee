import type {
  EeveeMessageRef,
  ProjectId,
  TicketId,
  TreePage,
  TreeQuery,
  TreeRow,
  WorkerId,
} from "@eevee/protocol";
import { ArrowLeft, RefreshCw, Search, X } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { api, useQuery } from "./api.ts";
import { HistoryDateFilter } from "./conversation-date.tsx";
import { toActionProblem } from "./error-messages.ts";
import { useOverlay } from "./escape-stack.ts";
import { useFindShortcut } from "./find-shortcut.ts";
import { HistoryConditions, HistoryFilterMenu } from "./history-filters.tsx";
import { HistoryMarkEditor } from "./history-reader-mark-editor.tsx";
import { HistoryRow } from "./history-reader-row.tsx";
import {
  type HistoryFilters,
  type HistoryRequest,
  type HistoryState,
  historyDayViews,
  historyRequest,
  historyTarget,
  keyedRows,
  latestQuery,
  type MarkDraft,
  markEdits,
  moveTreeSelection,
  openContext,
  pageQuery,
  searchHistory,
  supplementQuery,
  toggleReference,
  treeRowKey,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { useVisit } from "./navigation.ts";
import type { MessageFocus, Quote } from "./quote.ts";
import { useRouterConversation } from "./router-conversation.tsx";
import { TranscriptSupplement } from "./transcript-supplement.tsx";
import { Empty, ErrorLine, Loading } from "./ui.tsx";

export type { HistoryRequest } from "./history-tree-core.ts";

export type HistoryTreeProps = {
  projectId: ProjectId;
  request?: HistoryRequest;
  hidden: boolean;
  actions?: ReactNode;
  quote?: Quote;
  onClose: () => void;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
  openTicket: (id: TicketId, workerId?: WorkerId) => void;
};

function HistoryUpdates({ page, refresh }: { page: TreePage; refresh: () => void }) {
  const { t } = useI18n();
  const { view } = useRouterConversation();
  const latest = view?.entries.at(-1)?.id;
  const [seen, setSeen] = useState({ page, latest });
  if (seen.page !== page || (!seen.latest && latest)) setSeen({ page, latest });
  if (!latest || !seen.latest || latest <= seen.latest) return null;
  return (
    <button
      type="button"
      className="icon"
      aria-label={t("Refresh history")}
      title={t("Refresh history")}
      onClick={refresh}
    >
      <RefreshCw aria-hidden="true" />
    </button>
  );
}

type HistoryVisit = {
  state: HistoryState;
  text: string;
  active?: string;
  editing?: number;
  searchTop: number;
  recordTop: number;
};

function rowAction(container: HTMLElement, row: TreeRow, callId?: string) {
  const key = treeRowKey(row);
  const entry = Array.from(container.querySelectorAll<HTMLElement>("[data-row-key]")).find(
    (node) => node.dataset.rowKey === key,
  );
  const actions = entry?.querySelectorAll<HTMLButtonElement>("[data-history-action]");
  return callId === undefined
    ? actions?.[0]
    : Array.from(actions ?? []).find((node) => node.dataset.callId === callId);
}

export default function HistoryTree({
  projectId,
  request,
  hidden,
  actions,
  quote,
  onClose,
  openMessage,
  openTicket,
}: HistoryTreeProps) {
  const { t, locale } = useI18n();
  const scope = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const searchTop = useRef(0);
  const recordTop = useRef(0);
  const pageEdge = useRef<"start" | "end" | undefined>(undefined);
  const returnTo = useRef<{ row: TreeRow; callId?: string } | undefined>(undefined);
  const pendingFocus = useRef(false);
  const located = useRef<HistoryRequest | undefined>(undefined);
  const [state, setState] = useState(() => historyRequest(searchHistory({}), request ?? {}));
  const [text, setText] = useState(request?.search ?? "");
  const [inputState, setInputState] = useState<"idle" | "focused" | "composing">("idle");
  const composing = inputState === "composing";
  const [active, setActive] = useState<string>();
  const [marks, edit] = useReducer(markEdits, { entries: new Map() });
  const current = marks.active === undefined ? undefined : marks.entries.get(marks.active);
  const draft = current?.draft;
  const [revision, setRevision] = useState(0);
  const { record, filters, results } = state;
  const searchVisible = !record && !hidden;
  if (!searchVisible && inputState !== "idle") setInputState("idle");
  const query = record?.query ?? results;
  const queryText = record?.fromResults ? results.query : query.query;
  const { data: page, error } = useQuery(
    useCallback(
      (signal: AbortSignal) => api.getRouterTree(projectId, query, signal),
      [projectId, query],
    ),
    revision,
    !hidden,
  );
  const viewingRecord = !!record;
  const supplement = !hidden && !error && !composing && supplementQuery(state, page, text);
  const days = historyDayViews(page?.rows ?? [], query, viewingRecord);
  const rows = days.flatMap((day) => day.ordered);
  const selected = rows.find((row) => treeRowKey(row) === active) ?? rows[0];
  const target = record?.target;
  const match = target && page ? historyTarget(page.rows, target) : undefined;
  const missing = !!(
    page &&
    target &&
    (target.around !== undefined ||
      target.editEntryId !== undefined ||
      target.summaryEntryId !== undefined ||
      target.toolCallId !== undefined) &&
    !match
  );

  const { entry, place } = useVisit();
  const visit = place.surface === "history" ? entry : undefined;
  useLayoutEffect(() => {
    if (!visit) return;
    return () => {
      visit.views.set("history", {
        state,
        text,
        active,
        editing: marks.active,
        searchTop: searchTop.current,
        recordTop: recordTop.current,
      } satisfies HistoryVisit);
    };
  }, [visit, state, text, active, marks.active]);

  const lastRequest = useRef(request);
  const lastVisit = useRef<typeof visit>(undefined);
  useLayoutEffect(() => {
    const arrived = lastVisit.current !== visit;
    lastVisit.current = visit;
    if (!visit) return;
    const saved = arrived ? (visit.views.get("history") as HistoryVisit | undefined) : undefined;
    if (!saved && lastRequest.current === request) return;
    lastRequest.current = request;
    edit({ type: "resume", entryId: saved?.editing });
    if (saved) {
      setState(saved.state);
      setText(saved.text);
      searchTop.current = saved.searchTop;
    } else {
      setState((current) => historyRequest(current, request ?? {}));
      if (request?.search?.trim()) {
        setText(request.search);
        searchTop.current = 0;
      }
    }
    returnTo.current = undefined;
    recordTop.current = saved?.recordTop ?? 0;
    pageEdge.current = undefined;
    located.current = saved?.state.record?.target;
    setActive(saved?.active);
  }, [request, visit]);

  function focusSearch() {
    if (record) {
      pageEdge.current = undefined;
      pendingFocus.current = true;
      returnTo.current = undefined;
      setState(historyRequest(state, {}));
    } else {
      search.current?.focus({ preventScroll: true });
      search.current?.select();
    }
  }
  useFindShortcut(scope, !hidden, focusSearch);
  useLayoutEffect(() => {
    if (hidden) return;
    if (viewingRecord || (visit?.returning && !pendingFocus.current))
      back.current?.focus({ preventScroll: true });
    else if (
      pendingFocus.current ||
      request?.search !== undefined ||
      !matchMedia("(pointer: coarse)").matches
    ) {
      search.current?.focus({ preventScroll: true });
      if (pendingFocus.current) search.current?.select();
      pendingFocus.current = false;
    } else back.current?.focus({ preventScroll: true });
  }, [hidden, viewingRecord, request, visit]);

  useLayoutEffect(() => {
    const container = scroll.current;
    if (
      hidden ||
      !container ||
      !page ||
      (target?.editEntryId !== undefined && target !== request && located.current !== target)
    )
      return;
    if (record && pageEdge.current) {
      const end = pageEdge.current === "end";
      pageEdge.current = undefined;
      const actions = container.querySelectorAll<HTMLElement>("[data-history-action]:enabled");
      actions[end ? actions.length - 1 : 0]?.focus({ preventScroll: true });
      container.scrollTop = end ? container.scrollHeight : 0;
      recordTop.current = container.scrollTop;
      return;
    }
    if (!record && returnTo.current) {
      const { row, callId } = returnTo.current;
      returnTo.current = undefined;
      container.scrollTop = searchTop.current;
      const button = rowAction(container, row, callId);
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (!target || located.current === target || !match) {
      container.scrollTop = record ? recordTop.current : searchTop.current;
      return;
    }
    located.current = target;
    setActive(treeRowKey(match));
    const button = rowAction(container, match, target.toolCallId);
    if (target.editEntryId !== undefined) {
      edit({ type: "open", row: match });
    } else button?.focus({ preventScroll: true });
    const detail = target.toolCallId !== undefined || target.summaryEntryId !== undefined;
    button?.scrollIntoView({ block: detail ? "start" : "center" });
    recordTop.current = container.scrollTop;
  }, [hidden, page, target, match, record, request]);

  function change(next: HistoryFilters) {
    searchTop.current = 0;
    setState(searchHistory({ ...next, query: text.trim() }));
    setActive(undefined);
  }
  useEffect(() => {
    if (hidden || record || composing || text.trim() === (results.query ?? "")) return;
    const timer = window.setTimeout(() => {
      searchTop.current = 0;
      setState(searchHistory({ ...filters, query: text.trim() }));
      setActive(undefined);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [hidden, record, text, filters, results.query, composing]);

  function goPage(next: TreeQuery) {
    setActive(undefined);
    if (record) {
      pageEdge.current = next.after === undefined ? "end" : "start";
      setState({ ...state, record: { ...record, query: next, target: {} } });
    } else {
      searchTop.current = 0;
      setState({ ...state, results: next });
    }
  }

  function pager(direction: "older" | "newer") {
    if (!page?.[direction]) return null;
    return (
      <div className="history-pager">
        {page.rows.length > 0 && (
          <button type="button" onClick={() => goPage(pageQuery(query, page, direction))}>
            {t(direction === "older" ? "Older" : "Newer")}
          </button>
        )}
        {direction === "newer" && (
          <button type="button" onClick={() => goPage(latestQuery(query))}>
            {t("Jump to latest")}
          </button>
        )}
      </div>
    );
  }

  function showContext(row: TreeRow, next: HistoryRequest) {
    if (!record) {
      searchTop.current = scroll.current?.scrollTop ?? 0;
      returnTo.current = { row, callId: next.toolCallId };
      setState(openContext(state, next));
      return;
    }
    const same =
      target?.around === next.around &&
      target?.toolCallId === next.toolCallId &&
      target?.summaryEntryId === next.summaryEntryId;
    setState({ ...state, record: { ...record, target: same ? {} : next } });
  }

  function returnToResults() {
    pageEdge.current = undefined;
    setActive(undefined);
    setState(historyRequest(state, {}));
  }
  function clearSearch() {
    setText("");
    search.current?.focus({ preventScroll: true });
  }
  function cancelEdit() {
    if (!draft || current?.busy) return;
    edit({ type: "close", draft });
    if (scroll.current) rowAction(scroll.current, draft.target)?.focus({ preventScroll: true });
  }
  useOverlay(!hidden && !!record?.fromResults, returnToResults);
  useOverlay(!hidden && !!draft, cancelEdit);
  useOverlay(searchVisible && inputState === "focused" && !!text, clearSearch);

  async function save(mark: MarkDraft, remove = false) {
    if (mark !== draft || current?.busy) return;
    edit({ type: "saving", draft: mark });
    try {
      const {
        target: { entryId },
        text: note,
        references,
      } = mark;
      await api.markRouterMessage(
        projectId,
        remove ? { entryId, remove } : { entryId, text: note, references },
      );
      edit({ type: "close", draft: mark });
      setRevision((current) => current + 1);
    } catch (error) {
      edit({ type: "failed", draft: mark, error: toActionProblem(error) });
    }
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return;
    const searching = event.target === search.current;
    if (
      !scroll.current ||
      !(event.target instanceof HTMLElement) ||
      (!searching && !event.target.hasAttribute("data-history-action"))
    )
      return;
    if (searching && event.key === "Enter") {
      event.preventDefault();
      if (selected && text.trim() === (query.query ?? ""))
        rowAction(scroll.current, selected)?.click();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const next = moveTreeSelection(
      rows,
      active ? selected : undefined,
      event.key === "ArrowDown" ? 1 : -1,
    );
    if (!next) return;
    setActive(treeRowKey(next));
    const button = rowAction(scroll.current, next);
    if (!searching) button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: "nearest" });
  }

  const backLabel = t(record?.fromResults ? "Back to results" : "Back");
  const title = t(record ? "Full record" : "Conversation history");
  return (
    <section
      className="history-tree"
      aria-label={title}
      ref={scope}
      hidden={hidden}
      onKeyDown={keyDown}
    >
      <header className="history-title">
        <button
          type="button"
          className="icon"
          ref={back}
          title={backLabel}
          aria-label={backLabel}
          onClick={draft ? cancelEdit : record?.fromResults ? returnToResults : onClose}
        >
          <ArrowLeft aria-hidden="true" />
        </button>
        <h2>{title}</h2>
        {page && !hidden && !page.newer && !draft && (
          <HistoryUpdates page={page} refresh={() => goPage(latestQuery(query))} />
        )}
        {record && (
          <button
            type="button"
            className="icon"
            title={t("Search history")}
            aria-label={t("Search history")}
            onClick={focusSearch}
          >
            <Search aria-hidden="true" />
          </button>
        )}
        {actions}
      </header>
      {searchVisible && (
        <div className="history-head">
          <div className="history-search-row">
            <div className="history-search">
              <Search aria-hidden="true" />
              <input
                ref={search}
                type="search"
                maxLength={256}
                placeholder={t("Search history")}
                aria-label={t("Search history")}
                value={text}
                onChange={(event) => setText(event.target.value)}
                onFocus={() => setInputState("focused")}
                onBlur={() => setInputState("idle")}
                onCompositionStart={() => setInputState("composing")}
                onCompositionEnd={() => setInputState("focused")}
              />
              {text && (
                <button
                  type="button"
                  className="icon history-search-clear"
                  aria-label={t("Clear search")}
                  title={t("Clear search")}
                  onClick={clearSearch}
                >
                  <X aria-hidden="true" />
                </button>
              )}
            </div>
            <HistoryDateFilter
              projectId={projectId}
              date={filters.date}
              filter={query}
              onChange={(date) => change({ ...filters, date })}
            />
            <HistoryFilterMenu filters={filters} change={change} />
          </div>
          <HistoryConditions filters={filters} change={change} />
        </div>
      )}
      <div
        className="history-results scroll"
        ref={scroll}
        onScroll={(event) => {
          if (hidden || !page) return;
          const top = event.currentTarget.scrollTop;
          if (record) recordTop.current = top;
          else searchTop.current = top;
        }}
      >
        <div className="history-measure">
          <ErrorLine message={error} />
          {!page && !error && <Loading />}
          {pager(viewingRecord ? "older" : "newer")}
          {missing && (
            <p className="history-missing" role="status">
              {t("This message is no longer available.")}
            </p>
          )}
          {page &&
            !page.rows.length &&
            !missing &&
            (supplement ? (
              <TranscriptSupplement query={supplement} onClose={onClose} />
            ) : (
              <Empty>{t("No matching history.")}</Empty>
            ))}
          {page &&
            days.map(({ date, ordered }) => (
              <section key={date} className="history-day-group">
                <h3 className="history-day">
                  <time dateTime={date}>
                    {new Date(`${date}T00:00:00`).toLocaleDateString(locale, {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                      weekday: "short",
                    })}
                  </time>
                </h3>
                <ol className="history-list">
                  {keyedRows(ordered).map(({ row, key }) => (
                    <HistoryRow
                      key={key}
                      projectId={projectId}
                      row={row}
                      active={active === treeRowKey(row)}
                      conversationId={page.conversationId}
                      marked={!!query.marked}
                      quote={quote}
                      queryText={queryText ?? ""}
                      draft={draft}
                      detail={!hidden ? target : undefined}
                      onContext={record ? undefined : (next) => showContext(row, next)}
                      onDetail={(next) => showContext(row, next)}
                      onSelect={(next) => setActive(treeRowKey(next))}
                      onEdit={(row) => edit({ type: "open", row })}
                      onLink={(next) => {
                        if (draft) edit({ type: "change", draft: toggleReference(draft, next) });
                      }}
                      openTicket={openTicket}
                      openMessage={openMessage}
                    />
                  ))}
                </ol>
              </section>
            ))}
          {pager(viewingRecord ? "newer" : "older")}
        </div>
      </div>
      {current && !hidden && (
        <div className="history-mark-dock">
          <HistoryMarkEditor
            key={current.draft.target.entryId}
            edit={current}
            setDraft={(draft) => edit({ type: "change", draft })}
            save={save}
            cancel={cancelEdit}
          />
        </div>
      )}
    </section>
  );
}
