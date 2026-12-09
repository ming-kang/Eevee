import type { MemoryForestNode, MemoryLeafKind, MemorySearchQueryOptions } from "@eevee/protocol";
import { ChevronDown, ChevronRight, FileText, Folder, Search, Trees } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import {
  activeMemoryLabels,
  highlightMemorySnippet,
  memoryDreamerState,
  memoryLeafLabel,
} from "./memory.ts";
import { Empty, ErrorLine } from "./ui.tsx";

const kinds = { user: "User", assistant: "Assistant", tool: "Tool" } satisfies Record<
  MemoryLeafKind,
  LocaleKey
>;
const dreamerLabels = {
  ready: "Ready",
  busy: "Busy",
  failing: "Failing",
  unavailable: "Unavailable",
} satisfies Record<ReturnType<typeof memoryDreamerState>, LocaleKey>;

type SpanNavigation = {
  projectId: string;
  active: ReadonlySet<string>;
  selected?: string;
  select: (label: string) => void;
  revision: number;
  dates: Intl.DateTimeFormat;
};

function SpanMeta({ span, dates }: { span: MemoryForestNode; dates: Intl.DateTimeFormat }) {
  const { t } = useI18n();
  const start = span.startAt ?? span.at;
  const end = span.endAt;
  return (
    <span className="memory-meta">
      {span.leafKind ? t(kinds[span.leafKind]) : t("{count} memory rows", { count: span.n })}
      {" · "}
      {span.label}
      {start !== undefined && (
        <>
          {" · "}
          {end !== undefined && end >= start ? dates.formatRange(start, end) : dates.format(start)}
        </>
      )}
    </span>
  );
}

function ActiveBadge({ active }: { active: boolean }) {
  const { t } = useI18n();
  return active && <span className="memory-active">{t("Active in Router")}</span>;
}

function SpanButton({ span, navigation }: { span: MemoryForestNode; navigation: SpanNavigation }) {
  const { t } = useI18n();
  const Icon = span.n > 1 ? Folder : FileText;
  return (
    <button
      type="button"
      className="memory-span"
      aria-current={navigation.selected === span.label || undefined}
      onClick={() => navigation.select(span.label)}
    >
      <span className="memory-span-title">
        <Icon aria-hidden="true" />
        {span.n > 1 ? t("Chapter {span}", { span: span.label }) : t(kinds[span.leafKind ?? "user"])}
        <ActiveBadge active={navigation.active.has(span.label)} />
      </span>
      <span className="memory-preview">{span.text}</span>
      <SpanMeta span={span} dates={navigation.dates} />
    </button>
  );
}

function useSpan(projectId: string, label: string, revision: number) {
  const load = useCallback(
    (signal: AbortSignal) => api.getProjectMemorySpan(projectId, label, signal),
    [projectId, label],
  );
  return useQuery(load, revision, Boolean(label));
}

function SpanBranch({ span, navigation }: { span: MemoryForestNode; navigation: SpanNavigation }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const branch = span.n > 1;
  return (
    <li>
      <div className="memory-tree-row">
        {branch && (
          <button
            type="button"
            className="icon memory-expand"
            aria-label={t(expanded ? "Collapse chapter {span}" : "Expand chapter {span}", {
              span: span.label,
            })}
            aria-expanded={expanded}
            aria-controls={expanded ? id : undefined}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <ChevronDown /> : <ChevronRight />}
          </button>
        )}
        <SpanButton span={span} navigation={navigation} />
      </div>
      {expanded && <BranchChildren id={id} label={span.label} navigation={navigation} />}
    </li>
  );
}

function BranchChildren({
  id,
  label,
  navigation,
}: {
  id: string;
  label: string;
  navigation: SpanNavigation;
}) {
  const { t } = useI18n();
  const { data, error } = useSpan(navigation.projectId, label, navigation.revision);
  return (
    <div id={id} className="memory-children">
      <ErrorLine message={error} />
      {data?.children ? (
        <ul className="memory-tree">
          {data.children.map((child) => (
            <SpanBranch key={child.label} span={child} navigation={navigation} />
          ))}
        </ul>
      ) : (
        !error && <Empty>{t("Loading…")}</Empty>
      )}
    </div>
  );
}

function SpanDetail({ label, navigation }: { label: string; navigation: SpanNavigation }) {
  const { t } = useI18n();
  const { data, error } = useSpan(navigation.projectId, label, navigation.revision);
  if (!data) return error ? <ErrorLine message={error} /> : <Empty>{t("Loading…")}</Empty>;
  const { span, children } = data;
  return (
    <>
      <header className="memory-detail-header">
        <div className="memory-span-title">
          <h3>
            {span.leafKind ? t(kinds[span.leafKind]) : t("Chapter {span}", { span: span.label })}
          </h3>
          <ActiveBadge active={navigation.active.has(span.label)} />
        </div>
        <SpanMeta span={span} dates={navigation.dates} />
      </header>
      <ErrorLine message={error} />
      {span.fullText !== undefined ? (
        <div className="memory-message">{span.fullText}</div>
      ) : (
        <Markdown source={span.text} />
      )}
      {!!children?.length && (
        <section className="memory-detail-children">
          <h4>{t("Child spans")}</h4>
          {children.map((child) => (
            <SpanButton key={child.label} span={child} navigation={navigation} />
          ))}
        </section>
      )}
    </>
  );
}

type Match = NonNullable<MemorySearchQueryOptions["match"]>;

export function MemoryPanel({
  projectId,
  connectionError,
  start,
  end,
}: {
  projectId: string;
  connectionError?: string;
  start?: ReactNode;
  end?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const [forestRevision, setForestRevision] = useState(0);
  const [selected, select] = useState<string>();
  const [activeOnly, setActiveOnly] = useState(false);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState<Match>("all");
  const [kind, setKind] = useState<MemoryLeafKind>();
  const [feedback, setFeedback] = useState<{ compacted?: boolean; reason?: string }>();
  const action = useAction();
  const loadForest = useCallback(
    (signal: AbortSignal) => api.getProjectMemoryForest(projectId, signal),
    [projectId],
  );
  const forest = useQuery(loadForest, forestRevision);
  const search = useCallback(
    (signal: AbortSignal) =>
      api.searchProjectMemory(projectId, query, { kind, match, limit: 50 }, signal),
    [projectId, query, kind, match],
  );
  const results = useQuery(search, 0, Boolean(query));
  const activeView = forest.data?.activeView;
  const active = useMemo(() => activeMemoryLabels(activeView ?? []), [activeView]);
  const dates = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }),
    [locale],
  );
  const navigation = {
    projectId,
    active,
    selected,
    select,
    dates,
    revision: forest.data?.nodeCount ?? 0,
  };
  useEffect(() => {
    const timer = window.setInterval(() => setForestRevision((current) => current + 1), 8000);
    return () => window.clearInterval(timer);
  }, []);

  function compact() {
    if (action.busy) return;
    setFeedback(undefined);
    void action.run(async () => {
      setFeedback(await api.compactRouter(projectId));
      setForestRevision((current) => current + 1);
    });
  }

  const data = forest.data;
  const dreamer = data?.dreamer;
  const dreamerState = dreamer && memoryDreamerState(dreamer);
  const dreamerDetail =
    dreamerState === "failing"
      ? (dreamer?.lastError ?? dreamer?.reason)
      : dreamerState === "unavailable"
        ? dreamer?.reason
        : undefined;

  return (
    <section className="pane memory-pane" aria-label={t("Memory")}>
      <header className="bar">
        <div className="header-lead">
          {start}
          <h1>
            <Trees /> {t("Memory")}
          </h1>
        </div>
        {end}
      </header>
      <div className="memory-panel">
        <div className="memory-toolbar">
          <div className="memory-stats">
            {data && (
              <>
                <span>{t("{count} leaves", { count: data.leafCount })}</span>
                <span>{t("{count} nodes", { count: data.nodeCount })}</span>
                {dreamerState && (
                  <span className="memory-status" data-state={dreamerState}>
                    <span className="ev-dot" aria-hidden="true" />
                    {t("Dreamer: {status}", { status: t(dreamerLabels[dreamerState]) })}
                  </span>
                )}
              </>
            )}
          </div>
          <button type="button" className="button" disabled={action.busy} onClick={compact}>
            {t(action.busy ? "Compacting" : "Compact now")}
          </button>
          {dreamerDetail && <p className="memory-feedback">{dreamerDetail}</p>}
          <ErrorLine message={action.error || forest.error || connectionError} />
          {feedback && (
            <p className="memory-feedback" role="status">
              {t(
                feedback.compacted === true
                  ? "Context compacted"
                  : feedback.compacted === false
                    ? "No compaction performed"
                    : "Compaction requested",
              )}
              {feedback.reason && ` · ${feedback.reason}`}
            </p>
          )}
        </div>
        <div className="memory-columns">
          <section className="memory-browser" aria-label={t("Memory Forest")}>
            <search>
              <form
                className="memory-search"
                onSubmit={(event) => {
                  event.preventDefault();
                  setQuery(input.trim());
                }}
              >
                <div className="memory-search-box">
                  <input
                    type="search"
                    aria-label={t("Search memory")}
                    placeholder={t("Search memory")}
                    value={input}
                    onChange={(event) => {
                      setInput(event.target.value);
                      if (!event.target.value.trim()) setQuery("");
                    }}
                  />
                  <button type="submit" className="button" aria-label={t("Search memory")}>
                    <Search aria-hidden="true" />
                  </button>
                </div>
                <div className="memory-filters">
                  <select
                    aria-label={t("Memory search match")}
                    value={match}
                    onChange={(event) => setMatch(event.target.value === "any" ? "any" : "all")}
                  >
                    <option value="all">{t("All terms")}</option>
                    <option value="any">{t("Any term")}</option>
                  </select>
                  <select
                    aria-label={t("Memory message kind")}
                    value={kind ?? ""}
                    onChange={(event) => {
                      const value = event.target.value;
                      setKind(
                        value === "user" || value === "assistant" || value === "tool"
                          ? value
                          : undefined,
                      );
                    }}
                  >
                    <option value="">{t("All kinds")}</option>
                    <option value="user">{t("User")}</option>
                    <option value="assistant">{t("Assistant")}</option>
                    <option value="tool">{t("Tool")}</option>
                  </select>
                </div>
              </form>
            </search>
            <div className="memory-list-heading">
              <h3>{t(query ? "Search results" : "Memory Forest")}</h3>
              {!query && !!data?.leafCount && (
                <label className="memory-toggle">
                  <input
                    type="checkbox"
                    checked={activeOnly}
                    onChange={(event) => setActiveOnly(event.target.checked)}
                  />
                  {t("Active only")}
                </label>
              )}
            </div>
            <div className="memory-list scroll">
              {query ? (
                <>
                  <ErrorLine message={results.error} />
                  {results.data ? (
                    results.data.hits.length === 0 ? (
                      <Empty>{t("No matching memories")}</Empty>
                    ) : (
                      <ol className="memory-tree">
                        {results.data.hits.map((hit) => {
                          const label = memoryLeafLabel(hit.id);
                          let offset = 0;
                          return (
                            <li key={label}>
                              <button
                                type="button"
                                className="memory-span"
                                aria-current={selected === label || undefined}
                                onClick={() => select(label)}
                              >
                                <span className="memory-span-title">
                                  {t(kinds[hit.kind])}
                                  <ActiveBadge active={active.has(label)} />
                                </span>
                                <span className="memory-snippet">
                                  {highlightMemorySnippet(hit.snippet, query).map(
                                    ({ text, highlighted }) => {
                                      const key = offset;
                                      offset += text.length;
                                      return highlighted ? <mark key={key}>{text}</mark> : text;
                                    },
                                  )}
                                </span>
                                <span className="memory-meta">
                                  {label} · {dates.format(hit.at)}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ol>
                    )
                  ) : (
                    !results.error && <Empty>{t("Loading…")}</Empty>
                  )}
                </>
              ) : !data ? (
                !forest.error && <Empty>{t("Loading…")}</Empty>
              ) : data.leafCount === 0 ? (
                <Empty>{t("Memory builds as you converse with Router or run compaction.")}</Empty>
              ) : activeOnly ? (
                data.activeView.length ? (
                  <ul className="memory-tree">
                    {data.activeView.map((span) => (
                      <li key={span.label}>
                        <SpanButton span={span} navigation={navigation} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Empty>{t("No spans are active in Router.")}</Empty>
                )
              ) : (
                <ul className="memory-tree">
                  {data.roots.map((span) => (
                    <SpanBranch key={span.label} span={span} navigation={navigation} />
                  ))}
                </ul>
              )}
            </div>
          </section>
          <section className="memory-detail scroll" aria-label={t("Memory span details")}>
            {selected ? (
              <SpanDetail key={selected} label={selected} navigation={navigation} />
            ) : (
              !!(query || data?.leafCount) && <Empty>{t("Select a span to inspect it.")}</Empty>
            )}
          </section>
        </div>
      </div>
    </section>
  );
}
