import type { AgentRef, BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import { ChevronRight, RefreshCw, Search, X } from "lucide-react";
import {
  type ReactNode,
  type Ref,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useQuery } from "./api.ts";
import { useFindShortcut } from "./find-shortcut.ts";
import { useI18n } from "./i18n.tsx";
import type { TaskList } from "./task-list.ts";
import { filterTasksByMode, TASK_RECENT_LIMIT, type TaskFilterMode } from "./task-reader-core.ts";
import { ErrorLine } from "./ui.tsx";
import { TaskRow, useTaskClock } from "./worker-tasks.tsx";
import { activeTaskCount, isFailedTask, partitionTasks } from "./worker-tasks-core.ts";

export function TaskHeading({
  activeCount,
  titleId,
  titleRef,
  children,
}: {
  activeCount: number;
  titleId?: string;
  titleRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="task-reader-head-top">
      <h2
        className="task-reader-title"
        id={titleId}
        ref={titleRef}
        tabIndex={titleRef ? -1 : undefined}
      >
        {t("Tasks")}
      </h2>
      {activeCount > 0 && (
        <span className="task-reader-count">{t("{count} active", { count: activeCount })}</span>
      )}
      {children}
    </div>
  );
}

export function TaskGroup({
  title,
  tasks,
  renderRow,
}: {
  title: string;
  tasks: readonly BackgroundTaskRecord[];
  renderRow: (task: BackgroundTaskRecord) => ReactNode;
}) {
  if (!tasks.length) return null;
  return (
    <section className="task-reader-group">
      <h3 className="task-reader-group-title">{title}</h3>
      <ul className="task-reader-list">{tasks.map(renderRow)}</ul>
    </section>
  );
}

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

  const activeCount = useMemo(() => activeTaskCount(tasks), [tasks]);
  const failedCount = useMemo(() => tasks.filter(isFailedTask).length, [tasks]);
  const now = useTaskClock(activeCount > 0, enabled && !hidden);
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
    if (!document.querySelector("dialog[open]"))
      row.querySelector<HTMLElement>(".task-reader-row")?.focus({ preventScroll: true });
    row.scrollIntoView({ block: owner.kind === "worker" ? "start" : "nearest" });
  }, [focus, tasks, opened, enabled, hidden, owner.kind]);

  const emptyMessage = !loaded
    ? t("Loading…")
    : trimmedQuery || mode === "failed"
      ? t("No matching tasks.")
      : mode === "active"
        ? t("No active tasks.")
        : t("No tasks yet.");

  const renderRow = (task: BackgroundTaskRecord) => (
    <TaskRow
      key={task.id}
      task={task}
      projectId={projectId}
      owner={owner}
      open={opened === task.id}
      onToggle={() => setOpened(opened === task.id ? undefined : task.id)}
      now={now}
      enabled={enabled && !hidden}
      onStatus={update}
    />
  );

  return (
    <section ref={scope} className="task-reader" hidden={hidden} aria-label={t("Tasks")}>
      <header className="task-reader-head">
        <TaskHeading activeCount={activeCount}>
          <button
            type="button"
            className="icon task-reader-reload"
            aria-label={t("Refresh")}
            title={t("Refresh")}
            disabled={!loaded && !error}
            onClick={reload}
          >
            <RefreshCw />
          </button>
        </TaskHeading>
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
            {t("Active")}
            {activeCount > 0 && <small>{activeCount}</small>}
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
        </div>
        <div className="task-reader-search">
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
              onClick={() => {
                setQuery("");
                search.current?.focus();
              }}
            >
              <X />
            </button>
          )}
        </div>
        <ErrorLine message={error ?? extra.error} />
      </header>
      <div className="task-reader-scroll scroll" ref={bodyRef}>
        <div className="task-reader-measure">
          {activeMatches.length === 0 && past.length === 0 ? (
            !error && !extra.error && <p className="task-reader-empty">{emptyMessage}</p>
          ) : (
            <>
              <TaskGroup title={t("Active")} tasks={activeMatches} renderRow={renderRow} />
              <TaskGroup title={t("Recently finished")} tasks={visiblePast} renderRow={renderRow} />
              {paginatePast && earlierCount > 0 && (
                <button
                  type="button"
                  className="task-reader-earlier"
                  aria-expanded={showOlder}
                  onClick={() => setShowOlder((value) => !value)}
                >
                  <ChevronRight aria-hidden="true" />
                  <span>{t("Earlier")}</span>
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
