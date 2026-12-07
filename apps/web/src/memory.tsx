import type { MemoryForestNode, MemoryLeafKind, MemorySearchHit } from "@eevee/protocol";
import { ArrowLeft, ChevronRight, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { Translate } from "./i18n-core.ts";
import { Markdown } from "./markdown.tsx";
import {
  highlightMemoryMatches,
  type MemoryRange,
  memoryChapters,
  memoryContextPath,
  memoryHeadline,
  memoryRibbonRange,
  memoryText,
} from "./memory-view.ts";
import { Empty, ErrorLine } from "./ui.tsx";

const memoryRoles = {
  user: "You",
  assistant: "Router",
  tool: "Tool",
} as const satisfies Record<MemoryLeafKind, string>;

const memoryTurns = (t: Translate, count: number) =>
  t(count === 1 ? "{count} turn" : "{count} turns", { count });

function MemoryHits({
  projectId,
  query,
  onContext,
}: {
  projectId: string;
  query: string;
  onContext: (hit: MemorySearchHit) => void;
}) {
  const { t } = useI18n();
  const [result, setResult] = useState<{ hits?: MemorySearchHit[]; error?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.searchProjectMemory(projectId, query, undefined, controller.signal).then(
        ({ hits }) => {
          if (!controller.signal.aborted) setResult({ hits });
        },
        (error) => {
          if (!controller.signal.aborted) setResult({ error: errorMessage(error) });
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [projectId, query]);
  return (
    <>
      <ErrorLine message={result.error} />
      {!result.hits && !result.error && <Empty>{t("Loading…")}</Empty>}
      {result.hits?.length === 0 && <Empty>{t("No memory matches.")}</Empty>}
      {result.hits?.map((hit) => (
        <article className="memory-card" key={hit.id}>
          <p className="wrap-anywhere">
            {highlightMemoryMatches(hit.snippet, query).map(({ text, match, offset }) =>
              match ? <mark key={offset}>{text}</mark> : text,
            )}
          </p>
          <button className="memory-link" type="button" onClick={() => onContext(hit)}>
            {t("View context")} <ChevronRight />
          </button>
        </article>
      ))}
    </>
  );
}

function MemoryChapter({
  node,
  half,
  onExplore,
}: {
  node: MemoryForestNode;
  half?: "earlier" | "later";
  onExplore: () => void;
}) {
  const { t } = useI18n();
  const { text } = memoryText(node.text);
  const headline = memoryHeadline(text);
  const turns = memoryTurns(t, node.n);
  return (
    <button type="button" className="memory-card memory-chapter" onClick={onExplore}>
      {half && (
        <span className="memory-role">
          {t(half === "earlier" ? "Earlier · {count} turns" : "Later · {count} turns", {
            count: node.n,
          })}
        </span>
      )}
      {(headline || !half) && (
        <strong>{headline || (node.summarized ? turns : t("Organizing…"))}</strong>
      )}
      {text && <span className="memory-preview">{text}</span>}
      <span className="memory-card-footer">
        <span className="flex flex-wrap gap-x-2">
          {!half && <span>{turns}</span>}
          {!node.summarized && (headline || half) && <span>{t("Organizing…")}</span>}
        </span>
        <span className="memory-link">
          {t("Explore")} <ChevronRight />
        </span>
      </span>
    </button>
  );
}

function MemoryTurn({ node }: { node: MemoryForestNode }) {
  const { t } = useI18n();
  const { text, role = node.leafKind } = memoryText(node.fullText ?? node.text);
  return (
    <article className="memory-card">
      {role && <p className="memory-role">{t(memoryRoles[role])}</p>}
      <Markdown source={text} />
    </article>
  );
}

function MemoryDetail({
  projectId,
  range,
  depth,
  revision,
  onBack,
  onReset,
  onExplore,
}: {
  projectId: string;
  range: MemoryRange;
  depth: number;
  revision: number;
  onBack: () => void;
  onReset: () => void;
  onExplore: (range: MemoryRange) => void;
}) {
  const { t } = useI18n();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const result = await api.getProjectMemorySpan(projectId, range.label, signal);
      if (result.span.n !== 2 || !result.children) return result;
      const children = await Promise.all(
        result.children.map(async (child) =>
          child.fullText !== undefined
            ? child
            : (await api.getProjectMemorySpan(projectId, child.label, signal)).span,
        ),
      );
      return { ...result, children };
    },
    [projectId, range.label],
  );
  const { data, error } = useQuery(load, revision);
  return (
    <>
      <div className="memory-detail-header">
        <button type="button" className="memory-link" onClick={onBack}>
          <ArrowLeft /> {t(depth > 1 ? "Parent summary" : "All memory")}
        </button>
        <span>{memoryTurns(t, range.n)}</span>
      </div>
      <ErrorLine message={error} />
      {!data && !error && <Empty>{t("Loading…")}</Empty>}
      {data &&
        (data.span.n === 1 ? (
          <MemoryTurn node={data.span} />
        ) : (
          <article className="memory-card">
            {!data.span.summarized && <p className="memory-role">{t("Organizing…")}</p>}
            <Markdown source={memoryText(data.span.fullText ?? data.span.text).text} />
          </article>
        ))}
      {data?.span.n === 2 && data.children && (
        <>
          <h2 className="memory-role">{t("Original turns")}</h2>
          {data.children.map((child) => (
            <MemoryTurn key={child.label} node={child} />
          ))}
        </>
      )}
      {data &&
        data.span.n > 2 &&
        data.children?.map((child) => (
          <MemoryChapter
            key={child.label}
            node={child}
            half={child.id === data.span.id ? "earlier" : "later"}
            onExplore={() => onExplore(child)}
          />
        ))}
      {depth > 1 && (
        <button type="button" className="memory-link" onClick={onReset}>
          {t("Back to all memory")}
        </button>
      )}
    </>
  );
}

const formatTokens = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function Memory({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [path, setPath] = useState<MemoryRange[]>([]);
  const load = useCallback(
    (signal: AbortSignal) => api.getProjectMemoryForest(projectId, signal),
    [projectId],
  );
  const { data, error } = useQuery(load, revision);
  const chapters = data ? memoryChapters(data) : [];
  const needle = query.trim();
  const focused = needle ? undefined : path.at(-1);
  const turnCount = data?.leafCount ?? 0;
  const organizing = data && (data.dreamer.inFlight || data.pendingLeaves || data.pendingMerges);
  function explore(range: MemoryRange) {
    setPath((current) => [...current, range]);
  }
  function viewContext(hit: MemorySearchHit) {
    const context = data && memoryContextPath(data, hit.id);
    setPath(context?.length ? context : [{ id: hit.id, n: 1, label: `${hit.id}+1` }]);
    setQuery("");
  }

  return (
    <section className="pane" aria-label={t("Memory")}>
      <header className="memory-status">
        {data && (
          <>
            <span title={data.dreamer.lastError ?? data.dreamer.reason}>
              {t(data.dreamer.failing ? "Sync error" : organizing ? "Organizing" : "Memory synced")}
            </span>
            <span>{memoryTurns(t, turnCount)}</span>
            <span className="memory-budget">
              {formatTokens.format(data.budget.viewMaxTokens).toLowerCase()} /{" "}
              {formatTokens.format(data.budget.effectiveTokens).toLowerCase()}
            </span>
          </>
        )}
        <button
          type="button"
          className={data ? "icon" : "icon ml-auto"}
          aria-label={t("Refresh memory")}
          title={t("Refresh memory")}
          onClick={() => setRevision((current) => current + 1)}
        >
          <RefreshCw />
        </button>
      </header>
      <div className="memory-ribbon" aria-hidden="true">
        {chapters.map((chapter) => (
          <span
            key={chapter.label}
            className="memory-ribbon-chapter"
            style={memoryRibbonRange(chapter, turnCount)}
          />
        ))}
        <span
          className="memory-ribbon-focus"
          data-focused={Boolean(focused)}
          style={focused ? memoryRibbonRange(focused, turnCount) : undefined}
        />
      </div>
      <div className="panel-tools search">
        <Search />
        <input
          type="search"
          name="projectMemorySearch"
          aria-label={t("Search memory")}
          placeholder={t("Search memory…")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="scroll memory-list" key={focused?.label ?? "chapters"}>
        <ErrorLine message={error} />
        {needle ? (
          <MemoryHits key={needle} projectId={projectId} query={needle} onContext={viewContext} />
        ) : focused ? (
          <MemoryDetail
            projectId={projectId}
            range={focused}
            depth={path.length}
            revision={revision}
            onBack={() => setPath((current) => current.slice(0, -1))}
            onReset={() => setPath([])}
            onExplore={explore}
          />
        ) : (
          <>
            {!data && !error && <Empty>{t("Loading…")}</Empty>}
            {data && !chapters.length && <Empty>{t("No memory yet.")}</Empty>}
            {chapters.map((node) => (
              <MemoryChapter key={node.label} node={node} onExplore={() => explore(node)} />
            ))}
          </>
        )}
      </div>
    </section>
  );
}
