import {
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  ExpandMoreIcon,
  RefreshIcon,
  SearchIcon,
  TuneIcon,
  VisibilityIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton, Input, Section, SegmentedControl } from "@earendil-works/elanor-react";
import {
  estimateTokens,
  type MemoryForestNode,
  type MemoryForestResponse,
  type MemoryLeafKind,
  type MemorySearchHit,
  type ProjectSummary,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { createSerialSaver, type SerialSaver, type SyncStatus } from "../lib/auto-save.ts";
import { formatTokens } from "../lib/format.ts";
import { useI18n } from "../lib/i18n.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../lib/shortcut-stack.ts";
import { useAbortableAsync } from "../lib/useAbortableAsync.ts";
import { EvTooltip } from "./EvTooltip.tsx";
import { Markdown } from "./Markdown.tsx";
import { SyncStatusBadge } from "./SyncStatusBadge.tsx";

type MemoryTab = "forest" | "notes";
type ForestViewMode = "active" | "roots";
type NotesMode = "edit" | "preview";

function formatShortTime(ts: number | undefined): string | undefined {
  if (ts === undefined || !Number.isFinite(ts)) return undefined;
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return undefined;
  }
}

function LeafKindBadge({ kind }: { readonly kind: MemoryLeafKind }) {
  const { t } = useI18n();
  const label =
    kind === "user"
      ? t("memory.forest.kind.user")
      : kind === "assistant"
        ? t("memory.forest.kind.assistant")
        : t("memory.forest.kind.tool");
  return (
    <span className="ev-memory-kind-badge" data-kind={kind}>
      {label}
    </span>
  );
}

function ForestNodeRow({
  node,
  depth,
  expanded,
  childrenCache,
  leafCache,
  loadingSpans,
  onToggle,
}: {
  readonly node: MemoryForestNode;
  readonly depth: number;
  readonly expanded: ReadonlySet<string>;
  readonly childrenCache: ReadonlyMap<string, readonly MemoryForestNode[]>;
  readonly leafCache: ReadonlyMap<string, MemoryForestNode>;
  readonly loadingSpans: ReadonlySet<string>;
  readonly onToggle: (node: MemoryForestNode) => void;
}) {
  const { t } = useI18n();
  const isOpen = expanded.has(node.label);
  const isLoading = loadingSpans.has(node.label);
  const isLeaf = node.n === 1;
  const children = childrenCache.get(node.label);
  const detailedLeaf = leafCache.get(node.label);
  const timeLabel = formatShortTime(node.at ?? node.endAt);

  return (
    <div className="ev-forest-node" style={{ "--ev-forest-depth": depth } as React.CSSProperties}>
      <button
        type="button"
        className="ev-forest-row"
        data-open={isOpen ? "true" : undefined}
        data-leaf={isLeaf ? "true" : undefined}
        aria-expanded={isOpen}
        onClick={() => onToggle(node)}
      >
        <span className="ev-forest-chevron" aria-hidden="true">
          {isLoading ? (
            <span className="ev-spinner" />
          ) : isOpen ? (
            <ExpandMoreIcon width={15} height={15} />
          ) : (
            <ChevronRightIcon width={15} height={15} />
          )}
        </span>
        <span className="ev-forest-span-badge ev-mono">{node.label}</span>
        {node.leafKind && <LeafKindBadge kind={node.leafKind} />}
        <span className="ev-forest-summary" data-pending={!node.summarized ? "true" : undefined}>
          {node.summarized ? node.text : node.text || t("memory.forest.pendingNode")}
        </span>
        <span className="ev-forest-meta">
          {!isLeaf && (
            <span className="ev-forest-count ev-mono">
              {t("memory.forest.leafCount", { n: node.n })}
            </span>
          )}
          {timeLabel && <span className="ev-forest-time">{timeLabel}</span>}
        </span>
      </button>

      {isOpen && isLeaf && detailedLeaf?.fullText !== undefined && (
        <div className="ev-forest-leaf-detail">
          <pre className="ev-pre ev-forest-leaf-pre">{detailedLeaf.fullText}</pre>
        </div>
      )}

      {isOpen && !isLeaf && children && children.length > 0 && (
        <div className="ev-forest-children">
          {children.map((child) => (
            <ForestNodeRow
              key={child.label}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              childrenCache={childrenCache}
              leafCache={leafCache}
              loadingSpans={loadingSpans}
              onToggle={onToggle}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function MemoryPage({
  project,
  onBackToRouter,
  onProjectUpdated,
  onOpenMemorySettings,
}: {
  readonly project: ProjectSummary;
  readonly onBackToRouter: () => void;
  readonly onProjectUpdated: (project: ProjectSummary) => void;
  readonly onOpenMemorySettings: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<MemoryTab>("forest");

  const [text, setText] = useState(project.memory ?? "");
  const [notesMode, setNotesMode] = useState<NotesMode>("edit");
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");

  const [forest, setForest] = useState<MemoryForestResponse | undefined>(undefined);
  const [forestLoading, setForestLoading] = useState(false);
  const [viewMode, setViewMode] = useState<ForestViewMode>("active");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [childrenCache, setChildrenCache] = useState<Map<string, readonly MemoryForestNode[]>>(
    () => new Map(),
  );
  const [leafCache, setLeafCache] = useState<Map<string, MemoryForestNode>>(() => new Map());
  const [loadingSpans, setLoadingSpans] = useState<Set<string>>(() => new Set());

  const [searchInput, setSearchInput] = useState("");
  const [activeQuery, setActiveQuery] = useState<string | undefined>(undefined);
  const [searchHits, setSearchHits] = useState<readonly MemorySearchHit[]>([]);
  const [searchNextBefore, setSearchNextBefore] = useState<number | undefined>(undefined);
  const [searching, setSearching] = useState(false);
  const [inspectedHit, setInspectedHit] = useState<MemoryForestNode | undefined>(undefined);

  const [error, setError] = useState<string | undefined>(undefined);
  const { run: runLoadMemory } = useAbortableAsync();
  const { run: runLoadForest } = useAbortableAsync();
  const projectAbortRef = useRef<AbortController | null>(null);
  const projectRef = useRef(project);
  projectRef.current = project;
  const onProjectUpdatedRef = useRef(onProjectUpdated);
  onProjectUpdatedRef.current = onProjectUpdated;
  const savedTextRef = useRef(project.memory ?? "");
  const textRef = useRef(project.memory ?? "");
  const dirtyRef = useRef(false);
  const mountedRef = useRef(true);
  const saverRef = useRef<SerialSaver<string> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadForest = useCallback(
    async (options?: { readonly invalidateCache?: boolean }) => {
      setForestLoading(true);
      setError(undefined);
      try {
        const res = await runLoadForest((signal) => api.getProjectMemoryForest(project.id, signal));
        if (!res) return;
        if (options?.invalidateCache) {
          setExpanded(new Set());
          setChildrenCache(new Map());
          setLeafCache(new Map());
          setLoadingSpans(new Set());
          setInspectedHit(undefined);
        }
        setForest(res);
        setViewMode((prev) => {
          if (res.activeView.length === 0) return "roots";
          return prev;
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setForestLoading(false);
      }
    },
    [project.id, runLoadForest],
  );

  useEffect(() => {
    projectAbortRef.current?.abort();
    const controller = new AbortController();
    projectAbortRef.current = controller;

    const initialNotes = projectRef.current.memory ?? "";
    const targetProjectId = project.id;
    savedTextRef.current = initialNotes;
    textRef.current = initialNotes;
    dirtyRef.current = false;
    setText(initialNotes);
    setSyncStatus("idle");
    setForest(undefined);
    setSearching(false);
    setError(undefined);
    setExpanded(new Set());
    setChildrenCache(new Map());
    setLeafCache(new Map());
    setLoadingSpans(new Set());
    setActiveQuery(undefined);
    setSearchInput("");
    setSearchHits([]);
    setSearchNextBefore(undefined);
    setInspectedHit(undefined);

    let stale = false;
    const saver = createSerialSaver<string, string>({
      merge: (_prev, next) => next,
      save: async (nextText) => {
        const res = await api.putProjectMemory(targetProjectId, {
          memory: nextText.trim().length > 0 ? nextText : null,
        });
        return res.memory ?? "";
      },
      onSuccess: (persisted) => {
        const latestProject = projectRef.current;
        if (latestProject.id === targetProjectId) {
          onProjectUpdatedRef.current({
            ...latestProject,
            ...(persisted ? { memory: persisted } : { memory: undefined }),
          });
        }
        if (stale || !mountedRef.current) return;
        savedTextRef.current = persisted;
        setError(undefined);
        if (!saver.hasPending()) dirtyRef.current = false;
      },
      onError: (err) => {
        if (stale || !mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      },
      onStatusChange: (next) => {
        if (!stale && mountedRef.current) setSyncStatus(next);
      },
    });
    saverRef.current = saver;

    void runLoadMemory((signal) => api.getProjectMemory(targetProjectId, signal))
      .then((res) => {
        if (!res || stale || dirtyRef.current) return;
        const val = res.memory ?? "";
        savedTextRef.current = val;
        textRef.current = val;
        setText(val);
      })
      .catch((err) => {
        if (!stale) setError(err instanceof Error ? err.message : String(err));
      });
    void loadForest();

    return () => {
      stale = true;
      controller.abort();
      void saver.flush();
    };
  }, [project.id, runLoadMemory, loadForest]);

  const estimatedNotesTokens = useMemo(
    () => (text.trim().length > 0 ? estimateTokens(text) : 0),
    [text],
  );

  const flushNotes = useCallback(() => {
    if (textRef.current !== savedTextRef.current) {
      saverRef.current?.enqueue(textRef.current);
    } else {
      void saverRef.current?.flush();
    }
  }, []);

  useShortcutLayer({
    id: "memory-save",
    active: tab === "notes",
    priority: SHORTCUT_PRIORITY.PAGE,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        flushNotes();
        return true;
      }
      return false;
    },
  });

  const toggleNode = useCallback(
    async (node: MemoryForestNode) => {
      if (expanded.has(node.label)) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(node.label);
          return next;
        });
        return;
      }

      const alreadyCached =
        node.n === 1 ? leafCache.has(node.label) : childrenCache.has(node.label);
      if (alreadyCached) {
        setExpanded((prev) => new Set(prev).add(node.label));
        return;
      }

      const signal = projectAbortRef.current?.signal;
      setLoadingSpans((prev) => new Set(prev).add(node.label));
      try {
        const res = await api.getProjectMemorySpan(project.id, node.label, signal);
        if (signal?.aborted) return;
        if (node.n === 1) {
          setLeafCache((prev) => new Map(prev).set(node.label, res.span));
        } else if (res.children) {
          const childList = res.children;
          setChildrenCache((prev) => new Map(prev).set(node.label, childList));
        }
        setExpanded((prev) => new Set(prev).add(node.label));
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted) {
          setLoadingSpans((prev) => {
            const next = new Set(prev);
            next.delete(node.label);
            return next;
          });
        }
      }
    },
    [childrenCache, expanded, leafCache, project.id],
  );

  const runSearch = useCallback(
    async (query: string, before?: number) => {
      const trimmed = query.trim();
      if (!trimmed) {
        setActiveQuery(undefined);
        setSearchHits([]);
        setSearchNextBefore(undefined);
        setInspectedHit(undefined);
        return;
      }
      const signal = projectAbortRef.current?.signal;
      setSearching(true);
      setError(undefined);
      try {
        const res = await api.searchProjectMemory(
          project.id,
          trimmed,
          {
            ...(before === undefined ? {} : { before }),
            limit: 20,
          },
          signal,
        );
        if (signal?.aborted) return;
        setActiveQuery(res.query);
        setSearchHits((prev) => (before === undefined ? res.hits : [...prev, ...res.hits]));
        setSearchNextBefore(res.nextBefore);
        if (before === undefined) setInspectedHit(undefined);
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted) setSearching(false);
      }
    },
    [project.id],
  );

  const inspectSearchHit = useCallback(
    async (hit: MemorySearchHit) => {
      const label = `${hit.id}+1`;
      const cached = leafCache.get(label);
      if (cached) {
        setInspectedHit(cached);
        return;
      }
      const signal = projectAbortRef.current?.signal;
      setLoadingSpans((prev) => new Set(prev).add(label));
      try {
        const res = await api.getProjectMemorySpan(project.id, label, signal);
        if (signal?.aborted) return;
        setLeafCache((prev) => new Map(prev).set(label, res.span));
        setInspectedHit(res.span);
      } catch (err) {
        if (signal?.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal?.aborted) {
          setLoadingSpans((prev) => {
            const next = new Set(prev);
            next.delete(label);
            return next;
          });
        }
      }
    },
    [leafCache, project.id],
  );

  const dreamerBadge = useMemo(() => {
    if (!forest) return undefined;
    const { dreamer } = forest;
    if (!dreamer.active) return { tone: "muted", label: t("memory.dreamer.disabled") };
    if (dreamer.failing) return { tone: "warn", label: t("memory.dreamer.failing") };
    if (dreamer.inFlight > 0 || dreamer.queuedLeaves > 0 || dreamer.queuedMerges > 0) {
      return { tone: "active", label: t("memory.dreamer.active") };
    }
    return { tone: "ok", label: t("memory.dreamer.idle") };
  }, [forest, t]);

  const visibleNodes = useMemo(() => {
    if (!forest) return [];
    if (viewMode === "active" && forest.activeView.length > 0) return forest.activeView;
    return forest.roots;
  }, [forest, viewMode]);

  const pendingTotal = (forest?.pendingLeaves ?? 0) + (forest?.pendingMerges ?? 0);
  const dreamerReason = forest?.dreamer.reason?.trim() || undefined;
  const dreamerLastError = forest?.dreamer.lastError?.trim() || undefined;
  const showDistinctDreamerLastError =
    dreamerLastError !== undefined &&
    (dreamerReason === undefined || !dreamerReason.includes(dreamerLastError));
  const budgetCapped =
    forest !== undefined &&
    forest.budget.contextWindow !== undefined &&
    forest.budget.effectiveTokens < forest.budget.targetTokens;

  return (
    <section className="ev-page">
      <header className="ev-stage-header">
        <div className="ev-stage-header-lead">
          <Button hierarchy="tertiary" density="compact" onClick={onBackToRouter}>
            {t("nav.router")}
          </Button>
          <span className="ev-breadcrumb-sep" aria-hidden="true">
            /
          </span>
          <h1 className="ev-page-title">{t("project.tab.memory")}</h1>
          <SegmentedControl.Root
            className="ev-memory-header-tabs"
            density="compact"
            value={[tab]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "forest" || next === "notes") {
                if (tab === "notes" && next !== "notes") flushNotes();
                setTab(next);
              }
            }}
          >
            <SegmentedControl.Item value="forest">{t("memory.tab.forest")}</SegmentedControl.Item>
            <SegmentedControl.Item value="notes">{t("memory.tab.notes")}</SegmentedControl.Item>
          </SegmentedControl.Root>
        </div>

        <div className="ev-stage-header-actions">
          {tab === "forest" ? (
            <>
              {forest && forest.activeView.length > 0 && (
                <SegmentedControl.Root
                  density="compact"
                  value={[viewMode]}
                  onValueChange={(values) => {
                    const next = values[0];
                    if (next === "active" || next === "roots") setViewMode(next);
                  }}
                >
                  <SegmentedControl.Item value="active">
                    {t("memory.view.active")}
                  </SegmentedControl.Item>
                  <SegmentedControl.Item value="roots">
                    {t("memory.view.roots")}
                  </SegmentedControl.Item>
                </SegmentedControl.Root>
              )}
              <EvTooltip content={t("memory.configure")} side="bottom">
                <IconButton aria-label={t("memory.configure")} onClick={onOpenMemorySettings}>
                  <TuneIcon width={16} height={16} />
                </IconButton>
              </EvTooltip>
              <EvTooltip content={t("memory.refresh")} side="bottom">
                <IconButton
                  aria-label={t("memory.refresh")}
                  disabled={forestLoading}
                  onClick={() => void loadForest({ invalidateCache: true })}
                >
                  <RefreshIcon width={16} height={16} />
                </IconButton>
              </EvTooltip>
            </>
          ) : (
            <>
              <SyncStatusBadge status={syncStatus} />
              <span className="ev-inline-muted ev-mono ev-num">
                {t("memory.notes.tokens", { count: formatTokens(estimatedNotesTokens) })}
              </span>
              <EvTooltip
                content={t(notesMode === "edit" ? "memory.notes.preview" : "memory.notes.edit")}
                side="bottom"
              >
                <IconButton
                  aria-label={t(
                    notesMode === "edit" ? "memory.notes.preview" : "memory.notes.edit",
                  )}
                  onClick={() => {
                    if (notesMode === "edit") flushNotes();
                    setNotesMode((prev) => (prev === "edit" ? "preview" : "edit"));
                  }}
                >
                  {notesMode === "edit" ? (
                    <VisibilityIcon width={16} height={16} />
                  ) : (
                    <EditIcon width={16} height={16} />
                  )}
                </IconButton>
              </EvTooltip>
            </>
          )}
        </div>
      </header>

      {error && (
        <div className="ev-page-banner">
          <div className="ev-error-banner" role="alert">
            {error}
          </div>
        </div>
      )}

      {tab === "forest" ? (
        <div className="ev-page-scroll">
          <div className="ev-page-wide ev-memory-workspace">
            {forest && (
              <div className="ev-memory-status-card">
                <div className="ev-memory-status-row">
                  <div className="ev-memory-status-group">
                    <span className="ev-memory-status-label">{t("memory.dreamer.title")}</span>
                    {dreamerBadge && (
                      <span className="ev-memory-status-badge" data-tone={dreamerBadge.tone}>
                        {dreamerBadge.label}
                      </span>
                    )}
                    {forest.dreamer.modelKey && (
                      <span className="ev-memory-model-key ev-mono">{forest.dreamer.modelKey}</span>
                    )}
                  </div>
                  <div className="ev-memory-stats-group">
                    <span className="ev-memory-pill ev-mono">
                      {t("memory.stats.leaves", { count: forest.leafCount })}
                    </span>
                    <span className="ev-memory-pill ev-mono">
                      {t("memory.stats.nodes", { count: forest.nodeCount })}
                    </span>
                    {pendingTotal > 0 && (
                      <span className="ev-memory-pill ev-mono" data-tone="warn">
                        {t("memory.stats.pending", { count: pendingTotal })}
                      </span>
                    )}
                  </div>
                </div>
                {(dreamerReason || showDistinctDreamerLastError) && (
                  <div
                    className="ev-memory-dreamer-detail"
                    data-tone={
                      forest.dreamer.failing
                        ? "negative"
                        : !forest.dreamer.active
                          ? "muted"
                          : undefined
                    }
                  >
                    {dreamerReason && <span>{dreamerReason}</span>}
                    {showDistinctDreamerLastError && (
                      <span className="ev-memory-dreamer-error">
                        {t("memory.dreamer.lastError", { error: dreamerLastError })}
                      </span>
                    )}
                  </div>
                )}
                <div className="ev-memory-budget-line">
                  <span className="ev-mono ev-num">
                    {t("memory.budget.summary", {
                      effective: formatTokens(forest.budget.effectiveTokens),
                      view: formatTokens(forest.budget.viewMaxTokens),
                      headroom: formatTokens(forest.budget.headroomTokens),
                    })}
                  </span>
                  {budgetCapped && forest.budget.contextWindow !== undefined && (
                    <span className="ev-memory-cap-tag">
                      {t("memory.budget.capped", {
                        window: formatTokens(forest.budget.contextWindow),
                      })}
                    </span>
                  )}
                </div>
              </div>
            )}

            <form
              className="ev-memory-search-bar"
              onSubmit={(event) => {
                event.preventDefault();
                void runSearch(searchInput);
              }}
            >
              <Input
                className="ev-memory-search-input"
                type="text"
                value={searchInput}
                onValueChange={setSearchInput}
                placeholder={t("memory.search.placeholder")}
                aria-label={t("memory.search.placeholder")}
              />
              <Button
                type="submit"
                hierarchy="secondary"
                density="compact"
                iconStart={<SearchIcon width={15} height={15} />}
                pending={searching}
                disabled={searchInput.trim().length === 0}
              >
                {t("memory.search.submit")}
              </Button>
              {activeQuery !== undefined && (
                <Button
                  type="button"
                  hierarchy="tertiary"
                  density="compact"
                  iconStart={<CloseIcon width={14} height={14} />}
                  onClick={() => {
                    setSearchInput("");
                    setActiveQuery(undefined);
                    setSearchHits([]);
                    setSearchNextBefore(undefined);
                    setInspectedHit(undefined);
                  }}
                >
                  {t("memory.search.clear")}
                </Button>
              )}
            </form>

            {activeQuery !== undefined && (
              <div className="ev-memory-search-panel">
                <div className="ev-memory-search-head">
                  <span>{t("memory.search.results", { count: searchHits.length })}</span>
                </div>
                {searchHits.length === 0 ? (
                  <p className="ev-memory-empty-text">{t("memory.search.empty")}</p>
                ) : (
                  <div className="ev-memory-hit-list">
                    {searchHits.map((hit) => (
                      <button
                        key={hit.id}
                        type="button"
                        className="ev-memory-hit-row"
                        data-selected={inspectedHit?.id === hit.id ? "true" : undefined}
                        onClick={() => void inspectSearchHit(hit)}
                      >
                        <span className="ev-forest-span-badge ev-mono">#{hit.id}</span>
                        <LeafKindBadge kind={hit.kind} />
                        <span className="ev-memory-hit-snippet">{hit.snippet}</span>
                        <span className="ev-forest-time">{formatShortTime(hit.at)}</span>
                      </button>
                    ))}
                  </div>
                )}
                {searchNextBefore !== undefined && (
                  <div className="ev-memory-search-more">
                    <Button
                      hierarchy="tertiary"
                      density="compact"
                      pending={searching}
                      onClick={() => void runSearch(activeQuery, searchNextBefore)}
                    >
                      {t("memory.search.loadMore")}
                    </Button>
                  </div>
                )}
                {inspectedHit?.fullText !== undefined && (
                  <div className="ev-forest-leaf-detail ev-memory-hit-detail">
                    <div className="ev-memory-hit-detail-head">
                      <span className="ev-forest-span-badge ev-mono">{inspectedHit.label}</span>
                      {inspectedHit.leafKind && <LeafKindBadge kind={inspectedHit.leafKind} />}
                      <span className="ev-forest-time">{formatShortTime(inspectedHit.at)}</span>
                    </div>
                    <pre className="ev-pre ev-forest-leaf-pre">{inspectedHit.fullText}</pre>
                  </div>
                )}
              </div>
            )}

            <div className="ev-forest-card">
              {forestLoading && !forest ? (
                <div className="ev-memory-empty-box">
                  <span className="ev-spinner" />
                </div>
              ) : visibleNodes.length === 0 ? (
                <div className="ev-memory-empty-box">
                  <p className="ev-memory-empty-text">{t("memory.forest.empty")}</p>
                </div>
              ) : (
                <div className="ev-forest-tree">
                  {visibleNodes.map((node) => (
                    <ForestNodeRow
                      key={node.label}
                      node={node}
                      depth={0}
                      expanded={expanded}
                      childrenCache={childrenCache}
                      leafCache={leafCache}
                      loadingSpans={loadingSpans}
                      onToggle={(target) => void toggleNode(target)}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <Section.Root className="ev-note-surface">
          <Section.Content className="ev-note-content">
            {notesMode === "edit" ? (
              <textarea
                className="ev-note-editor"
                aria-label={t("memory.tab.notes")}
                value={text}
                onChange={(event) => {
                  const next = event.target.value;
                  textRef.current = next;
                  setText(next);
                  const changed = next !== savedTextRef.current;
                  dirtyRef.current = changed;
                  if (changed) saverRef.current?.schedule(next, 800);
                }}
                onBlur={flushNotes}
                placeholder={t("memory.placeholder")}
              />
            ) : (
              <div className="ev-memory-notes-preview">
                {text.trim().length > 0 ? (
                  <Markdown text={text} />
                ) : (
                  <p className="ev-memory-empty-text">{t("memory.notes.emptyPreview")}</p>
                )}
              </div>
            )}
          </Section.Content>
        </Section.Root>
      )}
    </section>
  );
}
