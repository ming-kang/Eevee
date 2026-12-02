import {
  ArrowDownwardIcon,
  CheckIcon,
  ContentCopyIcon,
  RefreshIcon,
  StopIcon,
  WrapTextIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton, SegmentedControl } from "@earendil-works/elanor-react";
import type { BackgroundTaskRecord, ProjectId, TicketId } from "@eevee/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { stripAnsi } from "../../lib/ansi.ts";
import {
  formatBytes,
  formatClock,
  formatDurationMs,
  isTaskActive,
  taskStatusLabel,
  taskStatusStage,
} from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { copyToClipboard } from "../../lib/markdown-utils.ts";
import { showToast } from "../../lib/toasts.ts";
import { AnsiText } from "../AnsiText.tsx";
import { EvTooltip } from "../EvTooltip.tsx";
import { SearchField } from "../SearchField.tsx";
import { ChatDuration } from "../transcript/ChatDuration.tsx";
import { useTicketTaskOutput } from "./useTicketTaskOutput.ts";

export type TaskMasterDetailItem = BackgroundTaskRecord & {
  readonly ticketId: TicketId;
};

export function TaskTerminalPane({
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
  const [wrapLines, setWrapLines] = useState(true);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  const canKill = task.status === "queued" || task.status === "running";
  const isStopping = task.status === "stopping";
  const statusText = taskStatusLabel(task.status, task.exitCode);

  const handleCopyOutput = async () => {
    const clean = stripAnsi(state.output.text);
    if (!clean) return;
    const ok = await copyToClipboard(clean);
    if (!ok) return;
    setCopied(true);
    showToast(t("transcript.copied"));
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div className="ev-term-pane">
      <div className="ev-term-controls">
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
      </div>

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

          <div className="ev-term-viewport" data-wrap={wrapLines || undefined}>
            <div className="ev-term-floating-bar">
              <div className="ev-term-hover-tools">
                <EvTooltip
                  content={wrapLines ? t("tasks.unwrapLines") : t("tasks.wrapLines")}
                  side="bottom"
                >
                  <button
                    type="button"
                    className="ev-term-tool-btn"
                    data-active={wrapLines || undefined}
                    aria-label={wrapLines ? t("tasks.unwrapLines") : t("tasks.wrapLines")}
                    onClick={() => setWrapLines((prev) => !prev)}
                  >
                    <WrapTextIcon width={14} height={14} />
                  </button>
                </EvTooltip>

                <EvTooltip
                  content={copied ? t("transcript.copied") : t("tasks.copyLog")}
                  side="bottom"
                >
                  <button
                    type="button"
                    className="ev-term-tool-btn"
                    aria-label={t("tasks.copyLog")}
                    disabled={state.output.text.length === 0}
                    onClick={() => void handleCopyOutput()}
                  >
                    {copied ? (
                      <CheckIcon width={14} height={14} />
                    ) : (
                      <ContentCopyIcon width={14} height={14} />
                    )}
                  </button>
                </EvTooltip>

                <EvTooltip
                  content={
                    state.readMode !== "tail"
                      ? t("tasks.followOnlyTail")
                      : state.follow
                        ? t("tasks.pauseFollow")
                        : t("tasks.resumeFollow")
                  }
                  side="bottom"
                >
                  <button
                    type="button"
                    className="ev-term-tool-btn"
                    data-active={(state.readMode === "tail" && state.follow) || undefined}
                    aria-label={t("tasks.follow")}
                    disabled={state.readMode !== "tail"}
                    onClick={() => state.setFollow((prev) => !prev)}
                  >
                    <ArrowDownwardIcon width={14} height={14} />
                  </button>
                </EvTooltip>

                <EvTooltip content={t("tasks.refresh")} side="bottom">
                  <button
                    type="button"
                    className="ev-term-tool-btn"
                    aria-label={t("tasks.refresh")}
                    onClick={state.refresh}
                  >
                    <RefreshIcon width={14} height={14} />
                  </button>
                </EvTooltip>
              </div>

              {(canKill || isStopping) && (
                <div className="ev-term-pinned-tools">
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
                      <EvTooltip content={t("tasks.kill")} side="bottom">
                        <IconButton
                          aria-label={t("tasks.kill")}
                          className="ev-term-kill-btn"
                          onClick={() => state.setConfirmKill(true)}
                        >
                          <StopIcon width={14} height={14} />
                        </IconButton>
                      </EvTooltip>
                    ))}
                  {isStopping && (
                    <span className="eevee-badge" data-tone="warning">
                      {t("tasks.stopping")}
                    </span>
                  )}
                </div>
              )}
            </div>

            <pre
              ref={state.preRef}
              className="ev-term-pre ev-mono"
              data-wrap={wrapLines || undefined}
              onScroll={state.handlePreScroll}
            >
              {state.loading && state.output.text.length === 0 ? (
                <span className="ev-inline-muted">{t("common.loading")}</span>
              ) : state.output.text.length > 0 ? (
                <AnsiText text={state.output.text} />
              ) : (
                <span className="ev-inline-muted">
                  {state.activeFilter ? t("tasks.noMatchOutput") : t("tasks.noOutput")}
                </span>
              )}
            </pre>
          </div>
        </>
      )}

      <div className="ev-term-footer ev-mono">
        <span className="ev-term-footer-status">
          {state.streaming && <span className="ev-dot" data-stage="working" />}
          <span>
            {state.output.matchInfo
              ? `${t("tasks.matchedLines", { total: state.output.matchInfo.totalMatchedLines })}${
                  state.output.matchInfo.matchedLines < state.output.matchInfo.totalMatchedLines
                    ? t("tasks.matchedShown", { shown: state.output.matchInfo.matchedLines })
                    : ""
                }`
              : state.readMode === "head"
                ? t("tasks.headWindow")
                : state.streaming
                  ? state.follow
                    ? `${t("tasks.streaming")} · ${t("tasks.following")}`
                    : `${t("tasks.streaming")} · ${t("tasks.paused")}`
                  : statusText}
          </span>
        </span>
        {state.output.matchInfo?.scanTruncated && (
          <span className="eevee-badge" data-tone="warning">
            {t("tasks.scanTruncated")}
          </span>
        )}
        <span className="ev-push-end ev-term-footer-meta">
          {state.output.totalBytes !== undefined && (
            <span>{formatBytes(state.output.totalBytes)}</span>
          )}
          <span>
            {task.endedAt !== undefined ? (
              formatDurationMs(task.endedAt - task.startedAt)
            ) : isTaskActive(task.status) ? (
              <ChatDuration startMs={task.startedAt} />
            ) : (
              formatClock(task.startedAt)
            )}
          </span>
        </span>
      </div>
    </div>
  );
}

export function TaskMasterDetail({
  projectId,
  tasks,
  loading,
  showTicketBadge = false,
  ticketTitlesById,
  onTaskUpdate,
}: {
  readonly projectId: ProjectId;
  readonly tasks: readonly TaskMasterDetailItem[];
  readonly loading: boolean;
  readonly showTicketBadge?: boolean;
  readonly ticketTitlesById?: ReadonlyMap<TicketId, string>;
  readonly onTaskUpdate: (ticketId: TicketId, updated: BackgroundTaskRecord) => void;
}) {
  const { t } = useI18n();
  const [selectedTaskKey, setSelectedTaskKey] = useState<string | null>(null);

  const activeTask = useMemo(() => {
    if (tasks.length === 0) return undefined;
    if (selectedTaskKey) {
      const found = tasks.find((item) => `${item.ticketId}:${item.id}` === selectedTaskKey);
      if (found) return found;
    }
    return tasks[0];
  }, [tasks, selectedTaskKey]);

  if (tasks.length === 0) {
    return (
      <div className="ev-inspector-empty">{loading ? t("common.loading") : t("tasks.empty")}</div>
    );
  }

  return (
    <div className="ev-tasks-panel ev-tasks-master-detail">
      <div className="ev-task-picker-list" role="listbox" aria-label={t("inspector.tab.tasks")}>
        {tasks.map((task) => {
          const taskKey = `${task.ticketId}:${task.id}`;
          const selected = activeTask && `${activeTask.ticketId}:${activeTask.id}` === taskKey;
          const statusText = taskStatusLabel(task.status, task.exitCode);
          const ticketTitle = ticketTitlesById?.get(task.ticketId);
          return (
            <EvTooltip
              key={taskKey}
              side="left"
              content={
                <span className="ev-tooltip-stack">
                  <span className="ev-tooltip-title ev-mono">{task.command}</span>
                  <span className="ev-tooltip-sub">
                    {showTicketBadge
                      ? `@${task.ticketId}${ticketTitle ? ` · ${ticketTitle}` : ""} · ${statusText}`
                      : statusText}
                  </span>
                </span>
              }
            >
              <button
                type="button"
                role="option"
                aria-selected={Boolean(selected)}
                className="ev-task-select-row"
                data-selected={selected || undefined}
                onClick={() => setSelectedTaskKey(taskKey)}
              >
                <span className="ev-dot" data-stage={taskStatusStage(task.status)} />
                <span className="ev-mono ev-truncate ev-task-cmd">{task.command}</span>
                {showTicketBadge && (
                  <span className="ev-overview-meta-pill ev-mono">{task.ticketId.slice(-6)}</span>
                )}
                <span className="ev-task-status ev-mono ev-num">
                  {task.endedAt !== undefined ? (
                    formatDurationMs(task.endedAt - task.startedAt)
                  ) : isTaskActive(task.status) ? (
                    <ChatDuration startMs={task.startedAt} />
                  ) : (
                    statusText
                  )}
                </span>
              </button>
            </EvTooltip>
          );
        })}
      </div>

      {activeTask && (
        <TaskTerminalPane
          key={`${activeTask.ticketId}:${activeTask.id}`}
          projectId={projectId}
          ticketId={activeTask.ticketId}
          task={activeTask}
          onTaskUpdate={(updated) => onTaskUpdate(activeTask.ticketId, updated)}
        />
      )}
    </div>
  );
}
