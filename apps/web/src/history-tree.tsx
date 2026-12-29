import type {
  EeveeMessageRef,
  ProjectId,
  TicketId,
  TreePage,
  TreeQuery,
  WorkerId,
} from "@eevee/protocol";
import { isTreeSearch } from "@eevee/protocol";
import { ArrowDown } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { api, useQuery } from "./api.ts";
import { toActionProblem } from "./error-messages.ts";
import { useOverlay } from "./escape-stack.ts";
import { findRanges } from "./find-highlight.ts";
import { useFindShortcut } from "./find-shortcut.ts";
import { HistorySearch, type InputState } from "./history-filters.tsx";
import { historyTerms } from "./history-matches-view.ts";
import { EarlierMessages, restoreHistoryTop } from "./history-page-view.tsx";
import { HistoryMarkEditor } from "./history-reader-mark-editor.tsx";
import { HistoryRow } from "./history-reader-row.tsx";
import { HistoryTitle } from "./history-title-view.tsx";
import {
  appendEarlier,
  type HistoryFilters,
  type HistoryRequest,
  type HistoryState,
  historyDayViews,
  historyRequest,
  historyScrollTop,
  historyTarget,
  latestQuery,
  type MarkDraft,
  markEdits,
  moveTreeSelection,
  openContext,
  pageQuery,
  searchHistory,
  supplementQuery,
  toggleReference,
  type treeFocus,
  treeRowKey,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { useVisit } from "./navigation.ts";
import type { MessageFocus, Quote } from "./quote.ts";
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

type HistoryVisit = {
  state: HistoryState;
  text: string;
  active?: string;
  editing?: number;
  searchTop?: number;
  recordTop: number;
  browse: Browse;
  recordDetail?: HistoryRequest;
  returnTo?: string;
};

type Browse = { extended?: TreePage; detail?: HistoryRequest };

function rowAction(container: HTMLElement, key: string) {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-row-key]"))
    .find((node) => node.dataset.rowKey === key)
    ?.querySelector<HTMLButtonElement>("[data-history-action]:enabled");
}

function toolButton(container: HTMLElement, entryId: number, callId: string) {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("[data-call-id]")).find(
    (button) => button.dataset.callId === callId && button.dataset.entryId === String(entryId),
  );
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
  const searchTop = useRef<number | undefined>(undefined);
  const [browse, setBrowse] = useState<Browse>({});
  const [recordDetail, setRecordDetail] = useState<HistoryRequest | undefined>(request);
  const [restoredDetail, setRestoredDetail] = useState<HistoryRequest>();
  const [showLatest, setShowLatest] = useState(false);
  const prepending = useRef<{ top: number; height: number } | undefined>(undefined);
  const reveal = useRef<HTMLElement | undefined>(undefined);
  const recordTop = useRef(0);
  const awaitingDetail = useRef(false);
  const pageEdge = useRef<"start" | "end" | undefined>(undefined);
  const returnTo = useRef<string | undefined>(undefined);
  const pendingFocus = useRef(false);
  const located = useRef<HistoryRequest | undefined>(undefined);
  const [state, setState] = useState(() => historyRequest(searchHistory({}), request ?? {}));
  const [text, setText] = useState(request?.search ?? "");
  const [inputState, setInputState] = useState<InputState>("idle");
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
  const isResults = !record && isTreeSearch(results);
  const reading = !record && !isResults;
  const detail = record ? recordDetail : browse.detail;
  const extended = reading ? browse.extended : undefined;
  const { data, error } = useQuery(
    useCallback(
      (signal: AbortSignal) => api.getRouterTree(projectId, query, signal),
      [projectId, query],
    ),
    revision,
    !hidden && !extended,
  );
  const page = extended ?? data;
  const viewingRecord = !!record;
  const supplement = !hidden && !error && !composing && supplementQuery(state, page, text);
  const days = useMemo(
    () => historyDayViews(page?.rows ?? [], query, viewingRecord),
    [page, query, viewingRecord],
  );
  const rows = days.flatMap((day) => day.items);
  const selected = rows.find((item) => item.key === active) ?? rows[0];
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
        browse,
        recordDetail,
        returnTo: returnTo.current,
        searchTop: searchTop.current,
        recordTop: recordTop.current,
      } satisfies HistoryVisit);
    };
  }, [visit, state, text, active, marks.active, browse, recordDetail]);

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
      setBrowse(saved.browse);
      setText(saved.text);
      searchTop.current = saved.searchTop;
    } else {
      setState((current) => historyRequest(current, request ?? {}));
      if (request?.search?.trim()) {
        setText(request.search);
        setBrowse({});
        searchTop.current = 0;
      }
    }
    setRecordDetail(saved ? saved.recordDetail : request);
    setRestoredDetail(saved?.recordDetail);
    returnTo.current = saved?.returnTo;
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
    if (prepending.current) {
      container.scrollTop = historyScrollTop(prepending.current, container.scrollHeight);
      prepending.current = undefined;
      searchTop.current = container.scrollTop;
      return;
    }
    if (!record) {
      if (returnTo.current) {
        rowAction(container, returnTo.current)?.focus({ preventScroll: true });
        returnTo.current = undefined;
      }
      return restoreHistoryTop(
        container,
        searchTop.current ?? (reading ? container.scrollHeight : 0),
        awaitingDetail,
      );
    }
    if (!target || located.current === target || !match) {
      return restoreHistoryTop(container, recordTop.current, awaitingDetail);
    }
    located.current = target;
    const button =
      target.toolCallId !== undefined
        ? toolButton(container, match.entryId, target.toolCallId)
        : rowAction(container, treeRowKey(match));
    const row = button?.closest<HTMLElement>("[data-row-key]");
    setActive(row?.dataset.rowKey);
    if (target.editEntryId !== undefined) edit({ type: "open", row: match });
    else button?.focus({ preventScroll: true });
    const selected = target.toolCallId !== undefined ? button : row;
    selected?.scrollIntoView({
      block:
        selected.offsetHeight > container.clientHeight || target.toolCallId || target.summaryEntryId
          ? "start"
          : "center",
    });
    recordTop.current = container.scrollTop;
  }, [hidden, page, target, match, record, request, reading]);

  useLayoutEffect(() => {
    if (
      hidden ||
      !queryText ||
      !match ||
      !scroll.current ||
      target?.toolCallId ||
      target?.summaryEntryId ||
      !CSS.highlights
    )
      return;
    const container = scroll.current;
    const row = rowAction(container, treeRowKey(match))?.closest<HTMLElement>("[data-row-key]");
    if (!row) return;
    const hits = historyTerms(queryText).flatMap((term) => findRanges(row, term));
    if (!hits.length) return;
    CSS.highlights.set("history-match", new Highlight(...hits));
    const hit = hits[0];
    if (hit && target !== restoredDetail)
      container.scrollTop +=
        hit.getBoundingClientRect().top -
        container.getBoundingClientRect().top -
        container.clientHeight / 3;
    return () => {
      CSS.highlights.delete("history-match");
    };
  }, [hidden, queryText, match, target, restoredDetail]);

  useLayoutEffect(() => {
    if (!reveal.current) return;
    reveal.current.scrollIntoView({ block: "nearest" });
    reveal.current = undefined;
  });

  function change(next: HistoryFilters) {
    searchTop.current = undefined;
    setBrowse({});
    setState(searchHistory({ ...next, query: text.trim() }));
    setActive(undefined);
  }
  useEffect(() => {
    if (hidden || record || composing || text.trim() === (results.query ?? "")) return;
    const timer = window.setTimeout(() => {
      searchTop.current = undefined;
      setBrowse({});
      setState(searchHistory({ ...filters, query: text.trim() }));
      setActive(undefined);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [hidden, record, text, filters, results.query, composing]);

  function goPage(next: TreeQuery) {
    setActive(undefined);
    if (record) {
      pageEdge.current = next.after === undefined ? "end" : "start";
      setRecordDetail(undefined);
      setState({ ...state, record: { ...record, query: next, target: {} } });
    } else {
      searchTop.current = undefined;
      setBrowse({});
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

  function showContext(key: string, next: HistoryRequest) {
    searchTop.current = scroll.current?.scrollTop ?? 0;
    returnTo.current = key;
    recordTop.current = 0;
    setRecordDetail(next);
    setState(openContext(state, next));
  }

  function returnToResults() {
    pageEdge.current = undefined;
    setActive(returnTo.current);
    setState(historyRequest(state, {}));
  }
  function clearSearch() {
    setText("");
    search.current?.focus({ preventScroll: true });
  }
  function cancelEdit() {
    if (!draft || current?.busy) return;
    edit({ type: "close", draft });
    if (scroll.current)
      rowAction(scroll.current, treeRowKey(draft.target))?.focus({ preventScroll: true });
  }
  useOverlay(!hidden && !!record?.fromResults, returnToResults);
  useOverlay(!hidden && !!draft, cancelEdit);
  useOverlay(searchVisible && !draft && inputState === "focused" && !!text, clearSearch);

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
      setBrowse((previous) => {
        const page = previous.extended;
        if (!page) return previous;
        const rows = page.rows.map((row) => {
          if (row.entryId !== entryId) return row;
          const marks = row.marks.filter((mark) => mark.author !== "user");
          if (!remove) marks.unshift({ author: "user", text: note.trim(), references });
          return { ...row, marks };
        });
        return { ...previous, extended: { ...page, rows } };
      });
      setRevision((current) => current + 1);
    } catch (error) {
      edit({ type: "failed", draft: mark, error: toActionProblem(error) });
    }
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (
      composing ||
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
        rowAction(scroll.current, selected.key)?.click();
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const next = moveTreeSelection(
      rows,
      active ? selected : undefined,
      event.key === "ArrowDown" ? 1 : -1,
    );
    if (!next) return;
    setActive(next.key);
    const button = rowAction(scroll.current, next.key);
    if (!searching) button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: "nearest" });
  }

  function openOriginal(focus: ReturnType<typeof treeFocus>) {
    if (focus?.kind === "ticket") openTicket(focus.ticketId, focus.workerId);
    else if (focus) openMessage(focus);
  }
  return (
    <section
      className="history-tree"
      aria-label={t(record ? "Message context" : "Conversation history")}
      ref={scope}
      hidden={hidden}
      onKeyDown={keyDown}
    >
      <HistoryTitle
        state={state}
        page={hidden ? undefined : page}
        detail={detail}
        back={back}
        editing={!!draft}
        actions={actions}
        onBack={draft ? cancelEdit : record?.fromResults ? returnToResults : onClose}
        refresh={() => goPage(latestQuery(query))}
        focusSearch={focusSearch}
        openOriginal={openOriginal}
      />
      {searchVisible && (
        <HistorySearch
          projectId={projectId}
          query={query}
          filters={filters}
          change={change}
          search={search}
          text={text}
          setText={setText}
          setInputState={setInputState}
          clearSearch={clearSearch}
        />
      )}
      <div
        className="history-results scroll"
        ref={scroll}
        onScroll={(event) => {
          if (hidden || !page || awaitingDetail.current) return;
          const top = event.currentTarget.scrollTop;
          if (record) recordTop.current = top;
          else searchTop.current = top;
          if (reading)
            setShowLatest(
              event.currentTarget.scrollHeight - top - event.currentTarget.clientHeight > 80,
            );
        }}
      >
        <div className="history-measure">
          <ErrorLine message={error} />
          {!page && !error && <Loading />}
          {reading && page?.older && !hidden && (
            <EarlierMessages
              projectId={projectId}
              page={page}
              query={query}
              append={(earlier) => {
                const container = scroll.current;
                if (!container) return;
                prepending.current = { top: container.scrollTop, height: container.scrollHeight };
                setBrowse((previous) => ({ ...previous, extended: appendEarlier(page, earlier) }));
              }}
            />
          )}
          {!reading && pager(viewingRecord ? "older" : "newer")}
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
            days.map(({ date, items }) => (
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
                  {items.map((item) => (
                    <HistoryRow
                      key={item.key}
                      projectId={projectId}
                      item={item}
                      active={active === item.key}
                      conversationId={page.conversationId}
                      quote={quote}
                      query={queryText ?? ""}
                      autoLocate={detail !== restoredDetail}
                      draft={draft}
                      detail={!hidden ? detail : undefined}
                      onContext={record ? undefined : (next) => showContext(item.key, next)}
                      onDetail={(next, button) => {
                        reveal.current = button;
                        if (record) setRecordDetail(next);
                        else setBrowse({ ...browse, detail: next });
                      }}
                      onSelect={() => setActive(item.key)}
                      onEdit={(row) => edit({ type: "open", row })}
                      onLink={(next) => {
                        if (draft) edit({ type: "change", draft: toggleReference(draft, next) });
                      }}
                      openOriginal={openOriginal}
                      openReference={(entryId) => openMessage({ kind: "message", entryId })}
                    />
                  ))}
                </ol>
              </section>
            ))}
          {!reading && pager(viewingRecord ? "newer" : "older")}
        </div>
      </div>
      {reading && showLatest && !draft && (
        <button
          type="button"
          className="history-latest"
          onClick={() => {
            const container = scroll.current;
            if (container) container.scrollTop = container.scrollHeight;
          }}
        >
          <ArrowDown aria-hidden="true" />
          {t("Jump to latest")}
        </button>
      )}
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
