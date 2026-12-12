import type {
  MemoryForestNode,
  MemoryForestResponse,
  MemoryLeafKind,
  MemorySearchQueryOptions,
} from "@eevee/protocol";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Layers,
  Search,
  Sparkles,
  Terminal,
  Trees,
  User,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import {
  groupMemoryRows,
  highlightMemorySnippet,
  memoryAncestors,
  memoryBody,
  memoryDayKey,
  memoryDreamerState,
  memoryLeafLabel,
  memoryNeighbours,
  memoryPulseKey,
  memoryRouterView,
  memoryTitle,
  stackDepth,
} from "./memory.ts";
import { usePickerPopover } from "./picker-popover.ts";
import { useMemoryPulse } from "./project-events.tsx";
import { Select } from "./select.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const kinds = { user: "User", assistant: "Assistant", tool: "Tool" } satisfies Record<
  MemoryLeafKind,
  LocaleKey
>;
const messageHeadings = {
  user: "User message",
  assistant: "Assistant message",
  tool: "Tool output",
} satisfies Record<MemoryLeafKind, LocaleKey>;
const kindIcons = { user: User, assistant: Sparkles, tool: Terminal } satisfies Record<
  MemoryLeafKind,
  unknown
>;

type Match = NonNullable<MemorySearchQueryOptions["match"]>;
type Translate = ReturnType<typeof useI18n>["t"];

const SEARCH_DELAY_MS = 250;
const DAY_MS = 86_400_000;
const kindFilters = [
  [undefined, "All"],
  ["user", "User"],
  ["assistant", "Assistant"],
  ["tool", "Tool"],
] as const satisfies readonly (readonly [MemoryLeafKind | undefined, LocaleKey])[];

type Formats = {
  readonly time: Intl.DateTimeFormat;
  readonly day: Intl.DateTimeFormat;
  readonly dayTime: Intl.DateTimeFormat;
};

type Navigation = {
  readonly projectId: string;
  readonly view: ReadonlySet<string>;
  readonly raw: ReadonlySet<string>;
  readonly order: readonly string[];
  readonly leafCount: number;
  readonly selected?: string;
  readonly select: (label: string) => void;
  readonly revision: number;
  readonly formats: Formats;
  readonly now: number;
};

function sameDay(a: number, b: number) {
  return memoryDayKey(a) === memoryDayKey(b);
}

/** Short time for a row: clock time today, otherwise the day; a range when it spans time. */
function rowTime(span: MemoryForestNode, formats: Formats, now: number) {
  const start = span.startAt ?? span.at;
  const end = span.endAt ?? start;
  if (start === undefined || end === undefined) return "";
  if (!sameDay(start, end)) return formats.day.formatRange(start, end);
  if (!sameDay(end, now)) return formats.day.format(end);
  return end > start ? formats.time.formatRange(start, end) : formats.time.format(start);
}

function fullTime(span: MemoryForestNode, formats: Formats) {
  const start = span.startAt ?? span.at;
  const end = span.endAt ?? start;
  if (start === undefined || end === undefined) return "";
  return end > start ? formats.dayTime.formatRange(start, end) : formats.dayTime.format(start);
}

function spanTitle(span: MemoryForestNode, t: Translate) {
  const title = memoryTitle(span.text);
  if (title) return title;
  return span.n > 1 ? t("Waiting for Dreamer") : t(kinds[span.leafKind ?? "user"]);
}

function KindIcon({ span }: { span: MemoryForestNode }) {
  const Icon = span.n > 1 || span.leafKind === undefined ? Layers : kindIcons[span.leafKind];
  return <Icon aria-hidden="true" />;
}

function useSpan(projectId: string, label: string, revision: number) {
  const load = useCallback(
    (signal: AbortSignal) => api.getProjectMemorySpan(projectId, label, signal),
    [projectId, label],
  );
  return useQuery(load, revision, Boolean(label));
}

function RowMeta({ span, navigation }: { span: MemoryForestNode; navigation: Navigation }) {
  const { t } = useI18n();
  if (navigation.raw.has(span.label)) {
    return (
      <>
        <span className="memory-chip" data-tone="raw">
          {t("Raw")}
        </span>
        <span>{t(kinds[span.leafKind ?? "user"])}</span>
      </>
    );
  }
  if (span.n === 1) return <span>{t(kinds[span.leafKind ?? "user"])}</span>;
  return (
    <>
      {!span.summarized && (
        <span className="memory-chip" data-tone="pending">
          {t("Not summarized yet")}
        </span>
      )}
      <span>{t("{count} messages", { count: span.n })}</span>
    </>
  );
}

function MemoryRow({
  span,
  navigation,
  nested = false,
}: {
  span: MemoryForestNode;
  navigation: Navigation;
  nested?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const branch = span.n > 1;
  const raw = navigation.raw.has(span.label);
  const selected = navigation.selected === span.label;
  const title = spanTitle(span, t);
  return (
    <li className="memory-row-item">
      <div
        className="memory-row"
        data-depth={raw ? undefined : stackDepth(span.n)}
        data-raw={raw || undefined}
        data-nested={nested || undefined}
        data-current={selected || undefined}
      >
        {branch ? (
          <button
            type="button"
            className="memory-row-icon memory-expand"
            aria-label={t(expanded ? "Collapse {title}" : "Expand {title}", { title })}
            aria-expanded={expanded}
            aria-controls={expanded ? id : undefined}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <ChevronDown /> : <ChevronRight />}
          </button>
        ) : (
          <span className="memory-row-icon">
            <KindIcon span={span} />
          </span>
        )}
        <button
          type="button"
          className="memory-row-main"
          aria-current={selected || undefined}
          title={span.label}
          onClick={() => {
            navigation.select(span.label);
            if (branch) setExpanded(true);
          }}
        >
          <span
            className="memory-row-title"
            data-pending={(branch && !span.summarized) || undefined}
          >
            {title}
          </span>
          <span className="memory-row-time">
            {rowTime(span, navigation.formats, navigation.now)}
          </span>
          <span className="memory-row-meta">
            <RowMeta span={span} navigation={navigation} />
          </span>
        </button>
      </div>
      {expanded && <RowChildren id={id} label={span.label} navigation={navigation} />}
    </li>
  );
}

function RowChildren({
  id,
  label,
  navigation,
}: {
  id: string;
  label: string;
  navigation: Navigation;
}) {
  const { t } = useI18n();
  const { data, error } = useSpan(navigation.projectId, label, navigation.revision);
  return (
    <div id={id} className="memory-row-children">
      <ErrorLine message={error} />
      {data?.children ? (
        <ul className="memory-rows">
          {data.children.map((child) => (
            <MemoryRow key={child.label} span={child} navigation={navigation} nested />
          ))}
        </ul>
      ) : (
        !error && <p className="memory-row-loading">{t("Loading…")}</p>
      )}
    </div>
  );
}

function Crumbs({ label, navigation }: { label: string; navigation: Navigation }) {
  const { t } = useI18n();
  const ancestors = memoryAncestors(label, navigation.view);
  return (
    <nav className="memory-crumbs" aria-label={t("Memory path")}>
      <span>{t("Router view")}</span>
      {ancestors.map((span) => (
        <span key={span.label} className="memory-crumb">
          <ChevronRight aria-hidden="true" />
          <button type="button" title={span.label} onClick={() => navigation.select(span.label)}>
            {t("{count} messages", { count: span.n })}
          </button>
        </span>
      ))}
    </nav>
  );
}

function SpanDetail({ label, navigation }: { label: string; navigation: Navigation }) {
  const { t } = useI18n();
  const { data, error } = useSpan(navigation.projectId, label, navigation.revision);
  if (!data) return error ? <ErrorLine message={error} /> : <Empty>{t("Loading…")}</Empty>;
  const { span, children } = data;
  const raw = navigation.raw.has(span.label);
  const inView = navigation.view.has(span.label);
  const leafKind = span.leafKind ?? "user";
  const leaf = span.n === 1 && span.leafKind !== undefined;
  const neighbours = memoryNeighbours(span.label, navigation.order, navigation.leafCount);
  return (
    <article className="memory-detail-body">
      <Crumbs label={span.label} navigation={navigation} />
      <h3>{leaf ? t(messageHeadings[leafKind]) : spanTitle(span, t)}</h3>
      <div className="memory-detail-meta">
        <span>{fullTime(span, navigation.formats)}</span>
        {span.n > 1 && <span>{t("{count} messages", { count: span.n })}</span>}
        {raw ? (
          <span className="memory-chip" data-tone="raw">
            {t("Raw · in context")}
          </span>
        ) : (
          inView && <span className="memory-chip">{t("In context")}</span>
        )}
        {span.n > 1 && !span.summarized && (
          <span className="memory-chip" data-tone="pending">
            {t("Not summarized yet")}
          </span>
        )}
        <code>{span.label}</code>
      </div>
      <ErrorLine message={error} />
      {span.fullText !== undefined ? (
        <div className="memory-message" data-kind={leafKind}>
          {span.fullText}
        </div>
      ) : span.summarized ? (
        <div className="memory-prose">
          <Markdown source={memoryBody(span.text)} />
        </div>
      ) : (
        <p className="memory-detail-note">
          {t("Dreamer has not summarized this part yet. The next level shows what it covers.")}
        </p>
      )}
      {!!children?.length && (
        <section className="memory-detail-children">
          <h4>{t("Next level · {count} parts", { count: children.length })}</h4>
          <ul className="memory-rows">
            {children.map((child) => (
              <MemoryRow key={child.label} span={child} navigation={navigation} nested />
            ))}
          </ul>
        </section>
      )}
      <footer className="memory-pager">
        <button
          type="button"
          className="memory-pager-step"
          disabled={neighbours.earlier === undefined}
          onClick={() => neighbours.earlier && navigation.select(neighbours.earlier)}
        >
          {t("← Earlier")}
        </button>
        <button
          type="button"
          className="memory-pager-step"
          disabled={neighbours.later === undefined}
          onClick={() => neighbours.later && navigation.select(neighbours.later)}
        >
          {t("Later →")}
        </button>
      </footer>
    </article>
  );
}

function Overview({
  data,
  navigation,
  children,
}: {
  data: MemoryForestResponse;
  navigation: Navigation;
  children?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const tokens = useMemo(
    () => new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }),
    [locale],
  );
  const summarized = data.activeView;
  const newestRaw = data.recent.at(-1)?.label;
  const first = summarized[0] ?? data.recent[0];
  const firstAt = first && (first.startAt ?? first.at);
  const dreamer = data.dreamer;
  const state = memoryDreamerState(dreamer);
  const pending = data.pendingLeaves + data.pendingMerges;
  const dreamerLine =
    state === "busy"
      ? t("Dreamer working · {count} left", { count: pending })
      : state === "failing"
        ? t("Dreamer failing")
        : state === "unavailable"
          ? t("Dreamer off")
          : t("Dreamer idle");
  const dreamerDetail =
    state === "failing"
      ? (dreamer.lastError ?? dreamer.reason)
      : state === "unavailable"
        ? dreamer.reason
        : undefined;
  const limit = data.budget.viewMaxTokens;
  const used = data.viewTokens;
  const rawSelected = navigation.selected !== undefined && navigation.raw.has(navigation.selected);
  return (
    <section className="memory-overview" aria-label={t("Memory overview")}>
      <div className="memory-overview-main">
        <h2>{t("What Router reads now: older parts are summarized, the latest is raw")}</h2>
        {data.leafCount > 0 && (
          <div className="memory-strip">
            {summarized.map((span, index) => {
              const pendingSpan = !span.summarized && span.n > 1;
              const tint = Math.round(10 + (index / Math.max(1, summarized.length - 1)) * 26);
              return (
                <button
                  key={span.label}
                  type="button"
                  style={
                    { flexGrow: Math.sqrt(span.n), "--memory-tint": `${tint}%` } as CSSProperties
                  }
                  data-pending={pendingSpan || undefined}
                  aria-current={navigation.selected === span.label || undefined}
                  title={memoryTitle(span.text) || span.label}
                  onClick={() => navigation.select(span.label)}
                >
                  {pendingSpan ? t("Not summarized yet") : t("{count} messages", { count: span.n })}
                </button>
              );
            })}
            {newestRaw !== undefined && (
              <button
                type="button"
                data-raw="true"
                style={{ flexGrow: Math.sqrt(data.recent.length) * 1.3 }}
                aria-current={rawSelected || undefined}
                title={t("Raw messages after the last compaction")}
                onClick={() => navigation.select(newestRaw)}
              >
                {t("Raw")}
              </button>
            )}
          </div>
        )}
        {firstAt !== undefined && (
          <div className="memory-strip-axis">
            <span>{navigation.formats.day.format(firstAt)}</span>
            <span>{t("Now")}</span>
          </div>
        )}
        {children}
      </div>
      <dl className="memory-overview-facts">
        {used !== undefined && limit > 0 && (
          <div className="memory-meter">
            <dt>{t("Memory view")}</dt>
            <dd>
              <b>{tokens.format(used)}</b> / {tokens.format(limit)} tokens
            </dd>
            <dd className="memory-meter-bar" aria-hidden="true">
              <span style={{ width: `${Math.min(100, (used / limit) * 100)}%` }} />
            </dd>
          </div>
        )}
        <div className="memory-dreamer" data-state={state} title={dreamer.modelKey}>
          <dt className="sr-only">Dreamer</dt>
          <dd>
            <span className="ev-dot" aria-hidden="true" />
            {dreamerLine}
          </dd>
          {dreamerDetail && <dd className="memory-dreamer-detail">{dreamerDetail}</dd>}
        </div>
        <div>
          <dt className="sr-only">{t("Messages")}</dt>
          <dd>{t("{count} messages in total", { count: data.leafCount })}</dd>
        </div>
      </dl>
    </section>
  );
}

function MoreMenu({ compacting, onCompact }: { compacting: boolean; onCompact: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover("down", 240, 200);
  return (
    <>
      <button
        type="button"
        className="icon"
        ref={trigger}
        aria-label={t("More actions")}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover memory-menu"
          ref={popover}
          id={id}
          role="menu"
          style={position}
        >
          <button
            type="button"
            role="menuitem"
            className="picker-row"
            disabled={compacting}
            onClick={() => {
              close(true);
              onCompact();
            }}
          >
            <span className="memory-menu-item">
              <span>{t(compacting ? "Compacting" : "Compact context")}</span>
              <span>{t("Compact Router context now")}</span>
            </span>
          </button>
        </div>
      )}
    </>
  );
}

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
  const [selected, setSelected] = useState<string>();
  const [focusDetail, setFocusDetail] = useState(false);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState<Match>("all");
  const [kind, setKind] = useState<MemoryLeafKind>();
  const [feedback, setFeedback] = useState<{ compacted?: boolean; reason?: string }>();
  const action = useAction();

  // The engine pushes a memory pulse over /events whenever the forest changes (at most once a
  // second); refetch only then instead of polling.
  const pulse = memoryPulseKey(useMemoryPulse());
  const seenPulse = useRef(pulse);
  useEffect(() => {
    if (seenPulse.current === pulse) return;
    seenPulse.current = pulse;
    setForestRevision((current) => current + 1);
  }, [pulse]);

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
  const data = forest.data;

  const formats = useMemo<Formats>(
    () => ({
      time: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }),
      day: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }),
      dayTime: new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
    }),
    [locale],
  );
  const groupDay = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", weekday: "short" }),
    [locale],
  );
  const relativeDay = useMemo(
    () => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }),
    [locale],
  );
  const routerView = useMemo(() => (data ? memoryRouterView(data) : []), [data]);
  const groups = useMemo(() => (data ? groupMemoryRows(data) : []), [data]);
  const view = useMemo(() => new Set(routerView.map(({ label }) => label)), [routerView]);
  const raw = useMemo(() => new Set(data?.recent.map(({ label }) => label)), [data]);
  const order = useMemo(() => routerView.map(({ label }) => label), [routerView]);
  const newest = order.at(-1);

  useEffect(() => {
    if (selected === undefined && newest !== undefined) setSelected(newest);
  }, [selected, newest]);
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(input.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [input]);

  const select = useCallback((label: string) => {
    setSelected(label);
    setFocusDetail(true);
  }, []);
  const now = Date.now();
  const navigation: Navigation = {
    projectId,
    view,
    raw,
    order,
    leafCount: data?.leafCount ?? 0,
    selected,
    select,
    revision: data?.nodeCount ?? 0,
    formats,
    now,
  };

  function compact() {
    if (action.busy) return;
    setFeedback(undefined);
    void action.run(async () => {
      setFeedback(await api.compactRouter(projectId));
      setForestRevision((current) => current + 1);
    });
  }

  const today = memoryDayKey(now);
  const yesterday = memoryDayKey(now - DAY_MS);
  const dayLabel = (key: string, at: number) => {
    const offset = key === today ? 0 : key === yesterday ? -1 : undefined;
    if (offset === undefined) return groupDay.format(at);
    const label = relativeDay.format(offset, "day");
    return label.charAt(0).toLocaleUpperCase(locale) + label.slice(1);
  };
  const omitted = data?.recentOmitted;

  const status = (
    <>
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
    </>
  );

  return (
    <section className="pane memory-pane" aria-label={t("Memory")}>
      <header className="bar">
        <div className="header-lead">
          {start}
          <h1>
            <Trees /> {t("Memory")}
          </h1>
        </div>
        <div className="memory-bar-actions">
          <search className="memory-search-box">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label={t("Search memory")}
              placeholder={t("Search memory")}
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          </search>
          <MoreMenu compacting={action.busy} onCompact={compact} />
          {end}
        </div>
      </header>
      <div className="memory-panel">
        {data ? (
          <Overview data={data} navigation={navigation}>
            {status}
          </Overview>
        ) : (
          <div className="memory-overview">{status}</div>
        )}
        <div className="memory-columns" data-focus={focusDetail ? "detail" : "list"}>
          <section className="memory-browser" aria-label={t("Router view")}>
            {query && (
              <div className="memory-filters">
                <fieldset className="segments" aria-label={t("Memory message kind")}>
                  {kindFilters.map(([value, label]) => (
                    <button
                      key={label}
                      type="button"
                      className="tab"
                      aria-pressed={kind === value}
                      onClick={() => setKind(value)}
                    >
                      {t(label)}
                    </button>
                  ))}
                </fieldset>
                {/\s/.test(query) && (
                  <Select
                    variant="compact"
                    ariaLabel={t("Memory search match")}
                    value={match}
                    minWidth={140}
                    options={[
                      { value: "all", label: t("All terms") },
                      { value: "any", label: t("Any term") },
                    ]}
                    onChange={setMatch}
                  />
                )}
              </div>
            )}
            <div className="memory-list scroll">
              {query ? (
                <>
                  <ErrorLine message={results.error} />
                  {results.data ? (
                    results.data.hits.length === 0 ? (
                      <Empty>{t("No matching memories")}</Empty>
                    ) : (
                      <ol className="memory-rows">
                        {results.data.hits.map((hit) => {
                          const label = memoryLeafLabel(hit.id);
                          const Icon = kindIcons[hit.kind];
                          const current = selected === label;
                          let offset = 0;
                          return (
                            <li key={label} className="memory-row-item">
                              <div
                                className="memory-row"
                                data-raw={raw.has(label) || undefined}
                                data-current={current || undefined}
                              >
                                <span className="memory-row-icon">
                                  <Icon aria-hidden="true" />
                                </span>
                                <button
                                  type="button"
                                  className="memory-row-main"
                                  aria-current={current || undefined}
                                  onClick={() => select(label)}
                                >
                                  <span className="memory-snippet">
                                    {highlightMemorySnippet(hit.snippet, query).map(
                                      ({ text, highlighted }) => {
                                        const key = offset;
                                        offset += text.length;
                                        return highlighted ? <mark key={key}>{text}</mark> : text;
                                      },
                                    )}
                                  </span>
                                  <span className="memory-row-time">
                                    {formats.dayTime.format(hit.at)}
                                  </span>
                                  <span className="memory-row-meta">
                                    {raw.has(label) && (
                                      <span className="memory-chip" data-tone="raw">
                                        {t("Raw")}
                                      </span>
                                    )}
                                    <span>{t(kinds[hit.kind])}</span>
                                  </span>
                                </button>
                              </div>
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
              ) : (
                groups.map((group) => (
                  <section key={group.key} className="memory-group">
                    <h3>
                      <span>
                        {group.kind === "raw"
                          ? t("Latest · raw in context")
                          : dayLabel(group.key, group.at)}
                      </span>
                      {group.kind === "raw" && (
                        <span>{t("{count} messages", { count: data.recent.length })}</span>
                      )}
                    </h3>
                    <ul className="memory-rows">
                      {group.items.map((span) => (
                        <MemoryRow key={span.label} span={span} navigation={navigation} />
                      ))}
                    </ul>
                    {group.kind === "raw" && omitted !== undefined && (
                      <p className="memory-omitted">
                        {t("{count} earlier raw messages are not listed. Search to find them.", {
                          count: omitted,
                        })}
                      </p>
                    )}
                  </section>
                ))
              )}
            </div>
          </section>
          <section className="memory-detail scroll" aria-label={t("Memory span details")}>
            <button type="button" className="memory-back" onClick={() => setFocusDetail(false)}>
              <ArrowLeft aria-hidden="true" />
              {t("Back to list")}
            </button>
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
