import type { AgentRef, BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import { ChevronRight, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useFindShortcut } from "./find-shortcut.ts";
import { useI18n } from "./i18n.tsx";
import type { TaskList } from "./task-list.ts";
import { filterTasksByMode, TASK_RECENT_LIMIT, type TaskFilterMode } from "./task-reader-core.ts";
import { ErrorLine } from "./ui.tsx";
import { TaskRow, useTaskClock } from "./worker-tasks.tsx";
import { isFailedTask, partitionTasks } from "./worker-tasks-core.ts";

export type TaskReaderProps = {
  readonly projectId: ProjectId;
  readonly owner: AgentRef;
  readonly taskList: TaskList;
  readonly enabled?: boolean;
  readonly hidden?: boolean;
  readonly focus?: { readonly taskId: BackgroundTaskId };
};

export function TaskReader({
  projectId,
  owner,
  taskList,
  enabled = true,
  hidden = false,
  focus,
}: TaskReaderProps) {
  const { t } = useI18n();
  const { tasks: listed, error, update, reload, loaded } = taskList;
  const missing =
    loaded && !error && focus && !listed.some((task) => task.id === focus.taskId)
      ? focus.taskId
      : undefined;
  const loadMissing = useCallback(
    async (signal: AbortSignal) => {
      if (!missing) return;
      return (await api.readTask(projectId, owner, missing, { signal, bytes: 1 })).task;
    },
    [projectId, owner, missing],
  );
  const extra = useQuery(loadMissing, 0, enabled && !hidden && !!missing);
  const tasks = useMemo(
    () => (extra.data ? [...listed, extra.data] : listed),
    [listed, extra.data],
  );
  const [mode, setMode] = useState<TaskFilterMode>("all");
  const [query, setQuery] = useState("");
  const [opened, setOpened] = useState<BackgroundTaskId>();
  const [showOlder, setShowOlder] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scope = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useFindShortcut(scope, enabled && !hidden, () => {
    search.current?.focus({ preventScroll: true });
    search.current?.select();
  });

  const scrolledFocus = useRef<object | undefined>(undefined);
  useLayoutEffect(() => {
    if (!focus) return;
    setMode("all");
    setQuery("");
    setShowOlder(true);
    setOpened(focus.taskId);
  }, [focus]);

  const { active: allActive } = useMemo(() => partitionTasks(tasks), [tasks]);
  const failedCount = useMemo(() => tasks.filter(isFailedTask).length, [tasks]);
  const now = useTaskClock(allActive.length > 0, enabled);
  const trimmedQuery = query.trim();

  const { active: activeMatches, past } = useMemo(
    () => partitionTasks(filterTasksByMode(tasks, mode, trimmedQuery)),
    [tasks, mode, trimmedQuery],
  );

  const paginatePast = owner.kind === "router" && mode === "all" && !trimmedQuery;
  const visiblePast = past.slice(0, paginatePast && !showOlder ? TASK_RECENT_LIMIT : past.length);
  const earlierCount = Math.max(0, past.length - TASK_RECENT_LIMIT);
  useLayoutEffect(() => {
    if (!enabled || hidden || !focus || opened !== focus.taskId || scrolledFocus.current === focus)
      return;
    if (!tasks.some((task) => task.id === focus.taskId)) return;
    const row = bodyRef.current?.querySelector<HTMLElement>(
      `[data-task-id="${CSS.escape(focus.taskId)}"]`,
    );
    if (!row) return;
    scrolledFocus.current = focus;
    if (owner.kind === "worker" && !document.querySelector("dialog[open]"))
      row.querySelector<HTMLElement>(".task-reader-row")?.focus({ preventScroll: true });
    row.scrollIntoView({ block: owner.kind === "worker" ? "start" : "nearest" });
  }, [focus, tasks, opened, enabled, hidden, owner.kind]);

  const pastTitle = trimmedQuery
    ? t("Matching tasks")
    : mode === "failed"
      ? t("Failed")
      : t("Recently finished");
  const emptyMessage = !loaded
    ? t("Loading…")
    : tasks.length === 0
      ? t("No background tasks.")
      : mode === "active"
        ? t("No running tasks.")
        : t("No matching tasks.");

  const renderRows = (rows: readonly BackgroundTaskRecord[]) => (
    <ul className="task-reader-list">
      {rows.map((task) => (
        <TaskRow
          key={task.id}
          task={task}
          projectId={projectId}
          owner={owner}
          open={opened === task.id}
          onToggle={() => setOpened(opened === task.id ? undefined : task.id)}
          now={now}
          enabled={enabled}
          onStatus={update}
        />
      ))}
    </ul>
  );

  return (
    <section ref={scope} className="task-reader" hidden={hidden} aria-label={t("Background tasks")}>
      <header className="task-reader-head">
        <div className="task-reader-head-top">
          <h2 className="task-reader-title">{t("Background tasks")}</h2>
          <label className="task-reader-search">
            <Search aria-hidden="true" />
            <input
              ref={search}
              type="search"
              value={query}
              placeholder={t("Search commands or IDs")}
              aria-label={t("Search commands or IDs")}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            {query && (
              <button
                type="button"
                className="icon task-reader-search-clear"
                aria-label={t("Clear search")}
                title={t("Clear search")}
                onClick={() => setQuery("")}
              >
                <X />
              </button>
            )}
          </label>
        </div>
        <div className="task-reader-filters">
          <button
            type="button"
            className="task-reader-filter"
            aria-pressed={mode === "all"}
            onClick={() => setMode("all")}
          >
            {t("All")}
          </button>
          <button
            type="button"
            className="task-reader-filter"
            aria-pressed={mode === "active"}
            onClick={() => setMode("active")}
          >
            {t("Running")}
            {allActive.length > 0 && <small>{allActive.length}</small>}
          </button>
          <button
            type="button"
            className="task-reader-filter"
            aria-pressed={mode === "failed"}
            onClick={() => setMode("failed")}
          >
            {t("Failed")}
            {failedCount > 0 && <small>{failedCount}</small>}
          </button>
          <button
            type="button"
            className="icon task-reader-reload"
            aria-label={t("Refresh")}
            title={t("Refresh")}
            onClick={reload}
          >
            <RefreshCw />
          </button>
        </div>
        <ErrorLine message={error ?? extra.error} />
      </header>
      <div className="task-reader-scroll scroll" ref={bodyRef}>
        <div className="task-reader-measure">
          {activeMatches.length === 0 && past.length === 0 ? (
            <p className="task-reader-empty">{emptyMessage}</p>
          ) : (
            <>
              {activeMatches.length > 0 && (
                <section className="task-reader-group">
                  <h3 className="task-reader-group-title">{t("Running")}</h3>
                  {renderRows(activeMatches)}
                </section>
              )}
              {visiblePast.length > 0 && (
                <section className="task-reader-group">
                  <h3 className="task-reader-group-title">{pastTitle}</h3>
                  {renderRows(visiblePast)}
                </section>
              )}
              {paginatePast && earlierCount > 0 && (
                <button
                  type="button"
                  className="task-reader-earlier"
                  aria-expanded={showOlder}
                  onClick={() => setShowOlder((value) => !value)}
                >
                  <ChevronRight aria-hidden="true" />
                  <span>{t("Earlier tasks")}</span>
                  <small>{earlierCount}</small>
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
