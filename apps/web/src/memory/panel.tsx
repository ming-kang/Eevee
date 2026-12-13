import type {
  MemoryOverviewResponse,
  MemoryReportReply,
  MemorySearchHit,
  MemoryUpdatedFrame,
  MemoryZoomNode,
  MemoryZoomResponse,
} from "@eevee/protocol";
import { ArrowLeft, ChevronRight, Search, Trees } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, errorMessage } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import type { LocaleKey } from "../i18n-core.ts";
import { Markdown } from "../markdown.tsx";
import { formatTokens, formatUsageCost } from "../ticket-usage-core.ts";
import { Empty, ErrorLine } from "../ui.tsx";
import {
  EMPTY_SEARCH,
  highlightParts,
  MEMORY_REFRESH_MS,
  MEMORY_SOURCES,
  memoryNotice,
  type NodeKind,
  nodeKind,
  type SearchForm,
  searchQuery,
  spanLabel,
  toggleSource,
  viewLine,
} from "./core.ts";

type Tab = "timeline" | "search" | "view";
type LeafPage = Extract<MemoryZoomResponse, { kind: "leaf" }>;

const TABS: readonly (readonly [Tab, LocaleKey])[] = [
  ["timeline", "Timeline"],
  ["search", "Search"],
  ["view", "Last compaction"],
];

const KIND_LABELS: Readonly<Record<NodeKind, LocaleKey>> = {
  raw: "Raw",
  concat: "Joined",
  summary: "Summarized",
  pending: "Awaiting summary",
  blocked: "Waiting for parts",
};

const SOURCE_LABELS: Readonly<Record<MemorySearchHit["source"], LocaleKey>> = {
  user: "User",
  assistant: "Assistant",
  inbox: "Inbox",
  report: "Report",
};

const AROUND = 2;

function useTime() {
  const { locale } = useI18n();
  const format = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }),
    [locale],
  );
  return (at: number) => format.format(at);
}

function StatusBar({ overview }: { overview: MemoryOverviewResponse | undefined }) {
  const { t } = useI18n();
  if (overview === undefined) return null;
  const { status, usage } = overview;
  const notice = memoryNotice(status);
  return (
    <div className="memory-status" data-notice={notice}>
      <span>{t("{count} entries", { count: status.leafCount })}</span>
      <span>{t("{count} awaiting summary", { count: status.pending })}</span>
      {status.failed > 0 && <span>{t("{count} failed summaries", { count: status.failed })}</span>}
      <span>
        {t("Dreamer {tokens} tokens · {cost}", {
          tokens: formatTokens(usage.totalTokens),
          cost: formatUsageCost(usage.cost),
        })}
      </span>
      {notice === "rebuilding" && <p>{t("Rebuilding memory…")}</p>}
      {notice === "no-dreamer" && <p>{t("No Dreamer model: long entries stay pending.")}</p>}
      {notice === "failing" && status.lastError !== undefined && (
        <p>{t("Dreamer error: {message}", { message: status.lastError })}</p>
      )}
    </div>
  );
}

function NodeRow({
  projectId,
  span,
  head,
  text,
  kind,
  version,
  selected,
  openLeaf,
}: {
  projectId: string;
  span: string;
  head: string;
  text: string;
  kind?: NodeKind;
  version: number;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const label = spanLabel(span);
  const leaf = label?.size === 1;
  return (
    <li className="memory-node" data-kind={kind}>
      <button
        type="button"
        className="memory-node-main"
        aria-expanded={leaf ? undefined : open}
        aria-current={leaf && selected === label?.start}
        onClick={() => {
          if (label === undefined) return;
          if (leaf) openLeaf(label.start);
          else setOpen(!open);
        }}
      >
        <span className="memory-node-head">
          {!leaf && <ChevronRight aria-hidden="true" data-open={open || undefined} />}
          <span className="memory-node-label">{head}</span>
          {kind && <span className="memory-chip">{t(KIND_LABELS[kind])}</span>}
        </span>
        <span className="memory-node-text">{text}</span>
      </button>
      {open && label !== undefined && (
        <BranchChildren
          projectId={projectId}
          span={label.label}
          version={version}
          selected={selected}
          openLeaf={openLeaf}
        />
      )}
    </li>
  );
}

function ZoomNodes({
  projectId,
  nodes,
  version,
  selected,
  openLeaf,
}: {
  projectId: string;
  nodes: readonly MemoryZoomNode[];
  version: number;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  return (
    <ul className="memory-nodes">
      {nodes.map((node) => {
        const line = viewLine(node.line);
        return (
          <NodeRow
            key={node.span}
            projectId={projectId}
            span={node.span}
            head={line.head}
            text={line.text}
            kind={nodeKind(node)}
            version={version}
            selected={selected}
            openLeaf={openLeaf}
          />
        );
      })}
    </ul>
  );
}

function BranchChildren({
  projectId,
  span,
  version,
  selected,
  openLeaf,
}: {
  projectId: string;
  span: string;
  version: number;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  const { t } = useI18n();
  const [nodes, setNodes] = useState<MemoryZoomNode[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    void version;
    const controller = new AbortController();
    api.zoomProjectMemory(projectId, { span }, controller.signal).then(
      (result) => {
        if (result.kind === "branch") setNodes(result.nodes);
        setError("");
      },
      (cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      },
    );
    return () => controller.abort();
  }, [projectId, span, version]);
  if (error) return <ErrorLine message={error} />;
  if (nodes === undefined) return <p className="memory-loading">{t("Loading…")}</p>;
  return (
    <ZoomNodes
      projectId={projectId}
      nodes={nodes}
      version={version}
      selected={selected}
      openLeaf={openLeaf}
    />
  );
}

function Highlighted({ hit }: { hit: MemorySearchHit }) {
  return (
    <span className="memory-snippet">
      {hit.snippetStart > 0 && "…"}
      {highlightParts(hit.snippet, hit.snippetStart, hit.matches).map((part, index) =>
        part.hit ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional slices of one snippet.
          <mark key={index}>{part.text}</mark>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional slices of one snippet.
          <span key={index}>{part.text}</span>
        ),
      )}
      {hit.snippetStart + hit.snippet.length < hit.length && "…"}
    </span>
  );
}

type SearchState = {
  readonly form: SearchForm;
  readonly hits: readonly MemorySearchHit[];
  readonly nextCursor?: number;
  readonly searched: boolean;
};

function SearchPane({
  projectId,
  state,
  setState,
  selected,
  openLeaf,
}: {
  projectId: string;
  state: SearchState;
  setState: (next: SearchState) => void;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  const { t } = useI18n();
  const time = useTime();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { form } = state;
  const setForm = (next: Partial<SearchForm>) => setState({ ...state, form: { ...form, ...next } });
  const run = async (cursor?: number) => {
    setBusy(true);
    setError("");
    try {
      const result = await api.searchProjectMemory(projectId, searchQuery(form, cursor));
      setState({
        form,
        hits: cursor === undefined ? result.hits : [...state.hits, ...result.hits],
        ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        searched: true,
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run();
  };
  return (
    <div className="memory-search stack">
      <form className="memory-search-form" onSubmit={submit}>
        <label className="memory-search-box">
          <Search aria-hidden="true" />
          <input
            name="memoryQuery"
            type="search"
            aria-label={t("Search memory")}
            placeholder={t("Search memory")}
            value={form.query}
            onChange={(event) => setForm({ query: event.target.value })}
          />
        </label>
        <fieldset className="segments" aria-label={t("Sources")}>
          {MEMORY_SOURCES.map((source) => (
            <button
              key={source}
              type="button"
              className="tab"
              aria-pressed={form.sources.includes(source)}
              onClick={() => setForm({ sources: toggleSource(form.sources, source) })}
            >
              {t(SOURCE_LABELS[source])}
            </button>
          ))}
        </fieldset>
        <input
          name="memoryTicket"
          aria-label={t("Ticket ID")}
          placeholder={t("Ticket ID")}
          value={form.ticketId}
          onChange={(event) => setForm({ ticketId: event.target.value })}
        />
        <input
          name="memorySince"
          type="date"
          aria-label={t("Since")}
          title={t("Since")}
          value={form.since}
          onChange={(event) => setForm({ since: event.target.value })}
        />
        <input
          name="memoryUntil"
          type="date"
          aria-label={t("Until")}
          title={t("Until")}
          value={form.until}
          onChange={(event) => setForm({ until: event.target.value })}
        />
        <select
          name="memoryOrder"
          aria-label={t("Order")}
          value={form.order}
          onChange={(event) =>
            setForm({ order: event.target.value === "oldest" ? "oldest" : "newest" })
          }
        >
          <option value="newest">{t("Newest first")}</option>
          <option value="oldest">{t("Oldest first")}</option>
        </select>
        <button type="submit" className="button" disabled={busy}>
          {t("Search")}
        </button>
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => setState({ form: EMPTY_SEARCH, hits: [], searched: false })}
        >
          {t("Clear")}
        </button>
      </form>
      <ErrorLine message={error} />
      {state.searched && state.hits.length === 0 && <Empty>{t("No matching memories")}</Empty>}
      <ul className="memory-hits">
        {state.hits.map((hit) => (
          <li key={hit.leafId}>
            <button
              type="button"
              className="memory-hit"
              aria-current={selected === hit.leafId}
              onClick={() => openLeaf(hit.leafId)}
            >
              <span className="memory-node-head">
                <span className="memory-node-label">
                  #{hit.leafId} {time(hit.at)}
                </span>
                <span className="memory-chip">{t(SOURCE_LABELS[hit.source])}</span>
                {hit.ticketIds.map((id) => (
                  <span key={id} className="memory-ref">
                    {id}
                  </span>
                ))}
              </span>
              <Highlighted hit={hit} />
            </button>
          </li>
        ))}
      </ul>
      {state.nextCursor !== undefined && (
        <button
          type="button"
          className="button memory-more"
          disabled={busy}
          onClick={() => void run(state.nextCursor)}
        >
          {t("Load more")}
        </button>
      )}
    </div>
  );
}

function LastView({
  projectId,
  overview,
  version,
  selected,
  openLeaf,
}: {
  projectId: string;
  overview: MemoryOverviewResponse | undefined;
  version: number;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  const { t } = useI18n();
  const time = useTime();
  const view = overview?.lastView;
  if (view === undefined) return <Empty>{t("No compaction has used memory yet.")}</Empty>;
  return (
    <div className="stack">
      <p className="memory-caption">
        {t("Injected at {time}, entry #{entry}", { time: time(view.at), entry: view.entryId })}
      </p>
      <ul className="memory-nodes">
        {view.lines.map((raw) => {
          const line = viewLine(raw);
          return (
            <NodeRow
              key={raw}
              projectId={projectId}
              span={line.span?.label ?? raw}
              head={line.head}
              text={line.text}
              version={version}
              selected={selected}
              openLeaf={openLeaf}
            />
          );
        })}
      </ul>
      {view.opening !== undefined && (
        <section className="memory-opening">
          <h3>{t("Working state at compaction")}</h3>
          <pre>{view.opening}</pre>
        </section>
      )}
    </div>
  );
}

function WorkerReply({ projectId, leafId }: { projectId: string; leafId: number }) {
  const { t } = useI18n();
  const time = useTime();
  const [reply, setReply] = useState<MemoryReportReply>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (reply === undefined)
    return (
      <div className="stack">
        <button
          type="button"
          className="button memory-more"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError("");
            api.getProjectMemoryReply(projectId, leafId).then(
              (result) => {
                setReply(result);
                setBusy(false);
              },
              (cause) => {
                setError(errorMessage(cause));
                setBusy(false);
              },
            );
          }}
        >
          {t("Open the Worker's original reply")}
        </button>
        <ErrorLine message={error} />
      </div>
    );
  return (
    <section className="memory-reply stack">
      <p className="memory-caption">
        {t("Worker run #{conversation}, reply entry #{entry}", {
          conversation: reply.conversationId,
          entry: reply.entryId,
        })}{" "}
        · {time(reply.at)}
      </p>
      <Markdown source={reply.text} />
    </section>
  );
}

function LeafDetail({
  projectId,
  leafId,
  openLeaf,
  openTicket,
  back,
}: {
  projectId: string;
  leafId: number;
  openLeaf: (leafId: number) => void;
  openTicket: (ticketId: string) => void;
  back: () => void;
}) {
  const { t } = useI18n();
  const time = useTime();
  const [offsets, setOffsets] = useState<number[]>([0]);
  const [page, setPage] = useState<LeafPage>();
  const [error, setError] = useState("");
  const [showReport, setShowReport] = useState(false);
  const offset = offsets.at(-1) ?? 0;
  useEffect(() => {
    const controller = new AbortController();
    api
      .zoomProjectMemory(
        projectId,
        { span: String(leafId), around: AROUND, ...(offset === 0 ? {} : { offset }) },
        controller.signal,
      )
      .then(
        (result) => {
          if (result.kind === "leaf") setPage(result);
          setError("");
        },
        (cause) => {
          if (!controller.signal.aborted) setError(errorMessage(cause));
        },
      );
    return () => controller.abort();
  }, [projectId, leafId, offset]);
  const leaf = page?.leaf;
  const preview = (items: LeafPage["before"]) =>
    items.map((item) => (
      <li key={item.leafId}>
        <button type="button" className="memory-hit" onClick={() => openLeaf(item.leafId)}>
          <span className="memory-node-head">
            <span className="memory-node-label">
              #{item.leafId} {time(item.at)}
            </span>
            <span className="memory-chip">{t(SOURCE_LABELS[item.source])}</span>
          </span>
          <span className="memory-snippet">{item.preview}</span>
        </button>
      </li>
    ));
  return (
    <article className="memory-detail stack">
      <button type="button" className="memory-back" onClick={back}>
        <ArrowLeft aria-hidden="true" /> {t("Back to list")}
      </button>
      <ErrorLine message={error} />
      {leaf === undefined || leaf.leafId !== leafId ? (
        !error && <p className="memory-loading">{t("Loading…")}</p>
      ) : (
        <>
          {page && page.before.length > 0 && (
            <ul className="memory-hits memory-around">{preview(page.before)}</ul>
          )}
          <header className="memory-detail-head">
            <span className="memory-node-label">
              #{leaf.leafId} {time(leaf.at)}
            </span>
            <span className="memory-chip">{t(SOURCE_LABELS[leaf.source])}</span>
            {leaf.ticketIds.map((id) => (
              <button key={id} type="button" className="memory-ref" onClick={() => openTicket(id)}>
                {id}
              </button>
            ))}
            {leaf.inboxId !== undefined && <span className="memory-ref">{leaf.inboxId}</span>}
          </header>
          {leaf.report !== undefined && (
            <div className="memory-actions">
              <button
                type="button"
                className="button"
                aria-pressed={showReport}
                onClick={() => setShowReport(!showReport)}
              >
                {t("View delivered report")}
              </button>
              {leaf.ticketIds[0] !== undefined && (
                <button
                  type="button"
                  className="button"
                  onClick={() => openTicket(leaf.ticketIds[0] as string)}
                >
                  {t("Open current Ticket")}
                </button>
              )}
            </div>
          )}
          {showReport && leaf.report !== undefined ? (
            <section className="memory-report stack">
              <Markdown source={leaf.text} />
              {leaf.report.answerEntryId === undefined ? (
                <p className="memory-caption">
                  {t("Worker run #{conversation}", { conversation: leaf.report.conversationId })}
                </p>
              ) : (
                <WorkerReply projectId={projectId} leafId={leaf.leafId} />
              )}
            </section>
          ) : (
            <div className="memory-text">{leaf.text}</div>
          )}
          {(offset > 0 || leaf.nextOffset !== undefined) && (
            <div className="memory-actions">
              <button
                type="button"
                className="button"
                disabled={offset === 0}
                onClick={() => setOffsets(offsets.slice(0, -1))}
              >
                {t("Previous page")}
              </button>
              <button
                type="button"
                className="button"
                disabled={leaf.nextOffset === undefined}
                onClick={() => {
                  if (leaf.nextOffset !== undefined) setOffsets([...offsets, leaf.nextOffset]);
                }}
              >
                {t("Next page")}
              </button>
            </div>
          )}
          {page && page.after.length > 0 && (
            <ul className="memory-hits memory-around">{preview(page.after)}</ul>
          )}
        </>
      )}
    </article>
  );
}

export function MemoryPanel({
  projectId,
  subscribeMemory,
  openTicket,
  start,
  end,
}: {
  projectId: string;
  subscribeMemory: (listener: (frame: MemoryUpdatedFrame) => void) => () => void;
  openTicket: (ticketId: string) => void;
  start?: ReactNode;
  end?: ReactNode;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<Tab>("timeline");
  const [overview, setOverview] = useState<MemoryOverviewResponse>();
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<number>();
  const [search, setSearch] = useState<SearchState>({
    form: EMPTY_SEARCH,
    hits: [],
    searched: false,
  });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await api.getProjectMemoryOverview(projectId, signal);
        setOverview(next);
        setVersion((value) => value + 1);
        setError("");
      } catch (cause) {
        if (!signal?.aborted) setError(errorMessage(cause));
      }
    },
    [projectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const stop = subscribeMemory(() => {
      if (timer.current !== undefined) return;
      timer.current = setTimeout(() => {
        timer.current = undefined;
        void load(controller.signal);
      }, MEMORY_REFRESH_MS);
    });
    return () => {
      stop();
      controller.abort();
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [load, subscribeMemory]);

  const nodes = overview?.nodes ?? [];
  return (
    <section className="pane" aria-label={t("Memory")}>
      <header className="bar">
        <div className="header-lead">
          {start}
          <h1>
            <Trees /> {t("Memory")}
          </h1>
        </div>
        <fieldset className="segments" aria-label={t("Memory")}>
          {TABS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="tab"
              aria-pressed={tab === value}
              onClick={() => setTab(value)}
            >
              {t(label)}
            </button>
          ))}
        </fieldset>
        {end}
      </header>
      <ErrorLine message={error} />
      <StatusBar overview={overview} />
      <div className="memory-columns" data-focus={selected === undefined ? "list" : "detail"}>
        <div className="memory-list scroll">
          {tab === "timeline" &&
            (overview !== undefined && nodes.length === 0 ? (
              <Empty>{t("No memory yet.")}</Empty>
            ) : (
              <ZoomNodes
                projectId={projectId}
                nodes={nodes}
                version={version}
                selected={selected}
                openLeaf={setSelected}
              />
            ))}
          {tab === "search" && (
            <SearchPane
              projectId={projectId}
              state={search}
              setState={setSearch}
              selected={selected}
              openLeaf={setSelected}
            />
          )}
          {tab === "view" && (
            <LastView
              projectId={projectId}
              overview={overview}
              version={version}
              selected={selected}
              openLeaf={setSelected}
            />
          )}
        </div>
        <div className="memory-pane scroll">
          {selected === undefined ? (
            <Empty>{t("Select an entry to read it.")}</Empty>
          ) : (
            <LeafDetail
              key={selected}
              projectId={projectId}
              leafId={selected}
              openLeaf={setSelected}
              openTicket={openTicket}
              back={() => setSelected(undefined)}
            />
          )}
        </div>
      </div>
    </section>
  );
}
