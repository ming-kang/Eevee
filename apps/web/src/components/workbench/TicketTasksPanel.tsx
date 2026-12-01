import {
  ArrowDownwardIcon,
  ChevronRightIcon,
  RefreshIcon,
  StopIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton, SegmentedControl } from "@earendil-works/elanor-react";
import type { BackgroundTaskRecord, ProjectId, TicketId } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import {
  formatBytes,
  formatClock,
  formatDurationMs,
  formatTime,
  isTaskActive,
  taskStatusLabel,
  taskStatusPhase,
  taskStatusStage,
  taskStatusTone,
} from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { SearchField } from "../SearchField.tsx";
import { useTicketTaskOutput } from "./useTicketTaskOutput.ts";

function TaskLogViewer({
  projectId,
  ticketId,
  task,
  onTaskUpdate,
}: {
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly task: BackgroundTaskRecord;
  readonly onTaskUpdate: (task: BackgroundTaskRecord) => void;
}) {
  const { t } = useI18n();
  const state = useTicketTaskOutput({ projectId, ticketId, task, onTaskUpdate });
  const canKill = task.status === "queued" || task.status === "running";
  const isStopping = task.status === "stopping";

  return (
    <div className="ev-task-log">
      <div className="ev-task-log-toolbar">
        <SegmentedControl.Root
          density="compact"
          value={[state.readMode]}
          onValueChange={(vals) => {
            const next = vals[0];
            if (next === "tail" || next === "head") state.setReadMode(next);
          }}
        >
          <SegmentedControl.Item value="tail">{t("tasks.modeTail")}</SegmentedControl.Item>
          <SegmentedControl.Item value="head">{t("tasks.modeHead")}</SegmentedControl.Item>
        </SegmentedControl.Root>

        <EvTooltip
          content={
            state.readMode !== "tail"
              ? t("tasks.followOnlyTail")
              : state.follow
                ? t("tasks.pauseFollow")
                : t("tasks.resumeFollow")
          }
          side="top"
        >
          <IconButton
            aria-label={t("tasks.follow")}
            aria-pressed={state.readMode === "tail" && state.follow}
            disabled={state.readMode !== "tail"}
            onClick={() => state.setFollow((prev) => !prev)}
          >
            <ArrowDownwardIcon width={14} height={14} />
          </IconButton>
        </EvTooltip>

        <EvTooltip content={t("tasks.refresh")} side="top">
          <IconButton aria-label={t("tasks.refresh")} onClick={state.refresh}>
            <RefreshIcon width={14} height={14} />
          </IconButton>
        </EvTooltip>

        <div className="ev-push-end ev-inline-actions">
          {state.streaming && (
            <span className="eevee-badge" data-tone="info">
              {t("tasks.streaming")}
            </span>
          )}
          {canKill &&
            (state.confirmKill ? (
              <>
                <Button
                  hierarchy="primary"
                  semantic="negative"
                  density="compact"
                  pending={state.killing}
                  onClick={() => void state.killSelected()}
                >
                  {t("tasks.confirmKill")}
                </Button>
                <Button
                  hierarchy="tertiary"
                  density="compact"
                  onClick={() => state.setConfirmKill(false)}
                >
                  {t("common.cancel")}
                </Button>
              </>
            ) : (
              <Button
                hierarchy="secondary"
                semantic="negative"
                density="compact"
                iconStart={<StopIcon width={14} height={14} />}
                onClick={() => state.setConfirmKill(true)}
              >
                {t("tasks.kill")}
              </Button>
            ))}
          {isStopping && (
            <span className="eevee-badge" data-tone="warning">
              {t("tasks.stopping")}
            </span>
          )}
        </div>
      </div>

      <SearchField
        size="compact"
        clearOnEscape
        value={state.filter}
        onChange={state.setFilter}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            state.applyFilterImmediate();
          }
        }}
        placeholder={t("tasks.filterPlaceholder")}
        ariaLabel={t("tasks.filterLabel")}
      />

      {task.logError && (
        <div className="ev-error-banner">{t("tasks.logWriteError", { error: task.logError })}</div>
      )}
      {state.logUnavailable ? (
        <div className="ev-warning-banner" role="status">
          {state.error ?? t("tasks.logUnavailable")}
        </div>
      ) : (
        <>
          {state.error && <div className="ev-error-banner">{state.error}</div>}

          <pre
            ref={state.preRef}
            className="ev-pre ev-task-log-pre"
            onScroll={state.handlePreScroll}
          >
            {state.loading && state.output.text.length === 0
              ? t("common.loading")
              : state.output.text.length > 0
                ? state.output.text
                : state.activeFilter
                  ? t("tasks.noMatchOutput")
                  : t("tasks.noOutput")}
          </pre>
        </>
      )}

      <div className="ev-task-log-foot ev-mono">
        <span>
          {state.output.matchInfo
            ? `${t("tasks.matchedLines", { total: state.output.matchInfo.totalMatchedLines })}${
                state.output.matchInfo.matchedLines < state.output.matchInfo.totalMatchedLines
                  ? t("tasks.matchedShown", { shown: state.output.matchInfo.matchedLines })
                  : ""
              }`
            : state.readMode === "head"
              ? t("tasks.headWindow")
              : state.follow
                ? t("tasks.following")
                : t("tasks.paused")}
        </span>
        {state.output.matchInfo?.scanTruncated && (
          <span className="eevee-badge" data-tone="warning">
            {t("tasks.scanTruncated")}
          </span>
        )}
        {state.output.totalBytes !== undefined && (
          <span className="ev-push-end">{formatBytes(state.output.totalBytes)}</span>
        )}
      </div>
    </div>
  );
}

export function TicketTasksPanel({
  projectId,
  ticketId,
  stateTasks,
}: {
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly stateTasks: readonly BackgroundTaskRecord[];
}) {
  const { t } = useI18n();
  const [fetchedTasks, setFetchedTasks] = useState<readonly BackgroundTaskRecord[]>([]);
  const [overrides, setOverrides] = useState<Record<string, BackgroundTaskRecord>>({});
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listTicketTasks(projectId, ticketId);
      setFetchedTasks(res.tasks);
    } catch {
      // State stream tasks remain visible even if list fails
    } finally {
      setLoading(false);
    }
  }, [projectId, ticketId]);

  useEffect(() => {
    setFetchedTasks([]);
    setOverrides({});
    setExpandedTaskId(null);
    void loadTasks();
  }, [loadTasks]);

  const handleTaskUpdate = useCallback((updated: BackgroundTaskRecord) => {
    setOverrides((prev) => ({ ...prev, [updated.id]: updated }));
  }, []);

  const mergedTasks = useMemo(() => {
    const byId = new Map<string, BackgroundTaskRecord>();
    for (const task of fetchedTasks) byId.set(task.id, task);
    for (const task of stateTasks) byId.set(task.id, task);
    for (const task of Object.values(overrides)) byId.set(task.id, task);
    return [...byId.values()].sort(
      (a, b) => taskStatusPhase(a.status) - taskStatusPhase(b.status) || b.startedAt - a.startedAt,
    );
  }, [fetchedTasks, stateTasks, overrides]);

  return (
    <div className="ev-tasks-panel">
      <div className="ev-tasks-panel-head">
        <span className="ev-inline-muted">{t("tasks.count", { count: mergedTasks.length })}</span>
        <EvTooltip content={t("common.refresh")} side="left">
          <IconButton
            aria-label={t("common.refresh")}
            disabled={loading}
            onClick={() => void loadTasks()}
          >
            <RefreshIcon width={15} height={15} />
          </IconButton>
        </EvTooltip>
      </div>

      {mergedTasks.length === 0 ? (
        <div className="ev-empty-box">{loading ? t("common.loading") : t("tasks.empty")}</div>
      ) : (
        <div className="ev-task-list">
          {mergedTasks.map((task) => {
            const expanded = expandedTaskId === task.id;
            const duration =
              task.endedAt !== undefined ? formatDurationMs(task.endedAt - task.startedAt) : "";
            return (
              <div key={task.id} className="ev-task-card" data-expanded={expanded || undefined}>
                <button
                  type="button"
                  className="ev-task-card-head"
                  aria-expanded={expanded}
                  onClick={() => setExpandedTaskId((prev) => (prev === task.id ? null : task.id))}
                >
                  <ChevronRightIcon
                    width={15}
                    height={15}
                    className={`ev-task-chev${expanded ? " open" : ""}`}
                  />
                  <span className="ev-dot" data-stage={taskStatusStage(task.status)} />
                  <span className="ev-mono ev-truncate ev-task-cmd">{task.command}</span>
                  <span className="eevee-badge" data-tone={taskStatusTone(task.status)}>
                    {taskStatusLabel(task.status, task.exitCode)}
                  </span>
                </button>

                <div className="ev-task-card-meta ev-mono">
                  <span>{task.id}</span>
                  <span>
                    {task.endedAt !== undefined
                      ? `${formatClock(task.startedAt)}–${formatClock(task.endedAt)}`
                      : formatClock(task.startedAt)}
                  </span>
                  {duration && <span>{duration}</span>}
                  {task.lastOutputAt !== undefined && (
                    <span>{t("tasks.lastOutput", { time: formatTime(task.lastOutputAt) })}</span>
                  )}
                  {isTaskActive(task.status) && (
                    <span className="eevee-badge" data-tone="info">
                      {t("tasks.streaming")}
                    </span>
                  )}
                </div>

                {expanded && (
                  <TaskLogViewer
                    projectId={projectId}
                    ticketId={ticketId}
                    task={task}
                    onTaskUpdate={handleTaskUpdate}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
