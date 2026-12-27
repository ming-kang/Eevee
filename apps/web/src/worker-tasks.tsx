import type { AgentRef, BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import type { TaskStreamEvent } from "@eevee/protocol/client";
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleStop,
  Clock,
  Copy,
  LoaderCircle,
  Square,
  SquareTerminal,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, useAction, useQuery, useStream } from "./api.ts";
import { CopyButton } from "./copy-button.tsx";
import { useCopyText } from "./copy-text.ts";
import { formatBytes } from "./document-text.ts";
import type { Problem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { ProblemDetails } from "./problem-details.tsx";
import type { TaskList } from "./task-list.ts";
import { LinkedOutput, TaskLog } from "./task-log.tsx";
import {
  appendTailChunk,
  formatTaskStart,
  previewTaskOutput,
  splitTaskCommand,
  TASK_PREVIEW_LINES,
  type TailOutputBuffer,
} from "./task-reader-core.ts";
import { cleanOutput } from "./transcript-tools.ts";
import { ErrorLine } from "./ui.tsx";
import {
  isActiveTask,
  isFailedTask,
  isOutputFinished,
  lastOutputLine,
  orderTasks,
  TASK_LAST_LINE_BYTES,
  TASK_STATUS_LABELS,
  TASK_TAIL_LIMIT,
  taskElapsed,
} from "./worker-tasks-core.ts";

export function TaskStatusIcon({ status }: { status: BackgroundTaskRecord["status"] }) {
  switch (status) {
    case "running":
      return <LoaderCircle className="task-status-icon animate-spin" data-tone="running" />;
    case "stopping":
      return <LoaderCircle className="task-status-icon animate-spin" data-tone="muted" />;
    case "queued":
      return <Clock className="task-status-icon" data-tone="muted" />;
    case "completed":
      return <CircleCheck className="task-status-icon" data-tone="done" />;
    case "failed":
    case "timed_out":
    case "interrupted":
      return <CircleAlert className="task-status-icon" data-tone="failed" />;
    case "cancelled":
      return <CircleStop className="task-status-icon" data-tone="muted" />;
  }
}

export function useTaskClock(active: boolean, enabled: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active || !enabled) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = () => setNow(Date.now());
    const start = () => {
      if (document.hidden || timer !== undefined) return;
      tick();
      timer = setInterval(tick, 1000);
    };
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const onVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    document.addEventListener("visibilitychange", onVisibility);
    start();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [active, enabled]);
  return now;
}

type OutputTarget = {
  readonly projectId: ProjectId;
  readonly owner: AgentRef;
  readonly task: BackgroundTaskRecord;
  readonly onStatus: (task: BackgroundTaskRecord) => void;
  readonly enabled: boolean;
};

function useTaskOutput({ projectId, owner, task, onStatus, enabled }: OutputTarget, bytes: number) {
  const taskId = task.id;
  const active = isActiveTask(task);
  const [live, setLive] = useState<TailOutputBuffer>();
  const [endError, setEndError] = useState<Problem>();
  const connect = useCallback(
    (signal: AbortSignal) =>
      api.streamTask(projectId, owner, taskId, { signal, mode: "tail", bytes }),
    [projectId, owner, taskId, bytes],
  );
  const receive = useCallback(
    (event: TaskStreamEvent) => {
      switch (event.type) {
        case "snapshot":
          onStatus(event.task);
          setLive({
            text: event.output.text.slice(-bytes),
            cut: event.output.fromByte > 0,
            endByte: event.output.endByte,
          });
          break;
        case "status":
          onStatus(event.task);
          break;
        case "chunk":
          setLive((previous) =>
            previous
              ? appendTailChunk(previous, event, bytes)
              : {
                  text: event.text.slice(-bytes),
                  cut: event.endByte - event.fromByte > bytes,
                  endByte: event.endByte,
                },
          );
          break;
        case "end":
          if (event.reason === "failed")
            setEndError({
              text: "The output of this task stopped before it finished.",
              ...(event.message && { detail: event.message }),
            });
          return isOutputFinished(event);
      }
      return undefined;
    },
    [bytes, onStatus],
  );
  const streamError = useStream(connect, receive, enabled && active);
  const loadTail = useCallback(
    (signal: AbortSignal) =>
      api.readTask(projectId, owner, taskId, { signal, mode: "tail", bytes }),
    [projectId, owner, taskId, bytes],
  );
  const { data: readData, error: readError } = useQuery(loadTail, 0, enabled && !active);
  useEffect(() => {
    if (readData && !active) onStatus(readData.task);
  }, [readData, active, onStatus]);
  const output: TailOutputBuffer | undefined =
    !active && readData
      ? {
          text: readData.output.text,
          cut: readData.output.truncated || readData.output.fromByte > 0,
          endByte: readData.output.endByte,
        }
      : live;
  return { output, error: endError ?? (active ? streamError : readError) };
}

export function TaskLastLine({ projectId, owner, task, onStatus, enabled }: OutputTarget) {
  const { output } = useTaskOutput(
    { projectId, owner, task, onStatus, enabled },
    TASK_LAST_LINE_BYTES,
  );
  const line = lastOutputLine(cleanOutput(output?.text ?? ""));
  if (!line) return null;
  return (
    <span className="task-reader-last" title={line}>
      {line}
    </span>
  );
}

function VisibleOutputCopy({ text }: { text: string }) {
  const { t } = useI18n();
  const { copied, copy } = useCopyText();
  return (
    <button
      type="button"
      className="button task-reader-copy-visible"
      disabled={!text}
      onClick={() => void copy(text)}
    >
      {copied ? <Check /> : <Copy />}
      {t(copied ? "Copied" : "Copy visible output")}
    </button>
  );
}

function TaskStopButton({
  projectId,
  owner,
  task,
  onStatus,
}: {
  projectId: ProjectId;
  owner: AgentRef;
  task: BackgroundTaskRecord;
  onStatus: (task: BackgroundTaskRecord) => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  return (
    <span className="task-reader-stop-box">
      <button
        type="button"
        className="button task-reader-stop"
        disabled={action.busy || task.status === "stopping"}
        onClick={() =>
          void action.run(async () => {
            onStatus((await api.killTask(projectId, owner, task.id)).task);
          })
        }
      >
        <Square aria-hidden="true" /> {t("Stop")}
      </button>
      {action.error && <ErrorLine message={action.error} />}
    </span>
  );
}

function TaskDetail({
  id,
  projectId,
  owner,
  task,
  onStatus,
  enabled,
}: {
  id?: string;
  projectId: ProjectId;
  owner: AgentRef;
  task: BackgroundTaskRecord;
  onStatus: (task: BackgroundTaskRecord) => void;
  enabled: boolean;
}) {
  const { locale, t } = useI18n();
  const [expandedLines, setExpandedLines] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const { output, error } = useTaskOutput(
    { projectId, owner, task, onStatus, enabled: enabled && !logOpen },
    TASK_TAIL_LIMIT,
  );
  const text = cleanOutput(output?.text ?? "");
  const preview = previewTaskOutput(text, expandedLines, TASK_PREVIEW_LINES);
  const active = isActiveTask(task);
  const exitCode = task.exitCode;
  const showExit = !active && exitCode !== undefined && exitCode !== 0;
  return (
    <div id={id} className="task-reader-detail">
      <div className="task-reader-log">
        <div className="task-reader-log-cmd">
          <SquareTerminal aria-hidden="true" />
          <code>{task.command}</code>
          <CopyButton
            label="Copy command"
            text={task.command}
            className="icon task-reader-copy-cmd"
          />
        </div>
        {(preview.hiddenCount > 0 || preview.collapsible) && (
          <button
            type="button"
            className="task-reader-more-lines"
            aria-expanded={expandedLines}
            onClick={() => setExpandedLines((value) => !value)}
          >
            <ChevronRight aria-hidden="true" />
            {expandedLines
              ? t("Show fewer lines")
              : t("Show {count} more lines", { count: preview.hiddenCount })}
          </button>
        )}
        <pre className="task-reader-pre scroll" data-wrap="true">
          {preview.text ? (
            <LinkedOutput text={preview.text} />
          ) : error?.code === "log_unavailable" ? (
            t("The output of this background task is no longer kept.")
          ) : (
            t(output ? "No task output yet." : "Loading…")
          )}
        </pre>
        <div className="task-reader-log-foot">
          <span className="task-reader-log-state" data-failed={showExit || undefined}>
            {showExit
              ? t("Exit code {code}", { code: exitCode ?? 0 })
              : active
                ? t("Live output")
                : output?.cut
                  ? t("Showing the last {size}", { size: formatBytes(TASK_TAIL_LIMIT) })
                  : t(TASK_STATUS_LABELS[task.status])}
          </span>
          <div className="task-reader-log-actions">
            <VisibleOutputCopy text={preview.text} />
            {task.logPath && (
              <button
                type="button"
                className="button task-reader-more-logs"
                onClick={() => setLogOpen(true)}
              >
                {t("More logs")}
              </button>
            )}
          </div>
        </div>
      </div>
      {error && error.code !== "log_unavailable" && <ErrorLine message={error} />}
      {task.error && <ProblemDetails detail={task.error} />}
      <div className="task-reader-detail-foot">
        <span className="task-reader-meta">
          {task.id} · {t("Started")} {formatTaskStart(task.startedAt, locale)}
        </span>
        <div className="task-reader-detail-actions">
          {active && (
            <TaskStopButton projectId={projectId} owner={owner} task={task} onStatus={onStatus} />
          )}
        </div>
      </div>
      {logOpen && (
        <TaskLog projectId={projectId} owner={owner} task={task} close={() => setLogOpen(false)} />
      )}
    </div>
  );
}

export function TaskRow({
  task,
  projectId,
  owner,
  open,
  onToggle,
  now,
  enabled,
  onStatus,
}: {
  task: BackgroundTaskRecord;
  projectId: ProjectId;
  owner: AgentRef;
  open: boolean;
  onToggle: () => void;
  now: number;
  enabled: boolean;
  onStatus: (task: BackgroundTaskRecord) => void;
}) {
  const { locale, t } = useI18n();
  const detailId = useId();
  const active = isActiveTask(task);
  const { summary } = splitTaskCommand(task.command);
  const duration = taskElapsed(task, now);
  const start = formatTaskStart(task.startedAt, locale);
  return (
    <li
      className="task-reader-item"
      data-task-id={task.id}
      data-failed={isFailedTask(task) || undefined}
      data-live={active || undefined}
    >
      <button
        type="button"
        className="task-reader-row"
        title={task.command}
        aria-expanded={open}
        aria-controls={open ? detailId : undefined}
        onClick={onToggle}
      >
        <TaskStatusIcon status={task.status} />
        <span className="task-reader-names">
          <code className="task-reader-summary">{summary}</code>
          {!open && active && (
            <TaskLastLine
              projectId={projectId}
              owner={owner}
              task={task}
              onStatus={onStatus}
              enabled={enabled}
            />
          )}
          <small className="task-reader-start">
            {start} · {duration}
          </small>
        </span>
        <span className="status task-reader-status" data-status={task.status}>
          {t(TASK_STATUS_LABELS[task.status])}
        </span>
        <time className="task-reader-duration tabular-nums">{duration}</time>
        <ChevronRight className="task-reader-chevron" aria-hidden="true" />
      </button>
      {open && (
        <TaskDetail
          id={detailId}
          projectId={projectId}
          owner={owner}
          task={task}
          onStatus={onStatus}
          enabled={enabled}
        />
      )}
    </li>
  );
}

type RunTasksProps = {
  readonly projectId: ProjectId;
  readonly owner: AgentRef;
  readonly focusTask?: { readonly taskId: BackgroundTaskId };
  readonly enabled?: boolean;
  readonly taskList: TaskList;
};

export function RunTasks({ projectId, owner, focusTask, enabled = true, taskList }: RunTasksProps) {
  const { t } = useI18n();
  const { tasks, error, update } = taskList;
  const [opened, setOpened] = useState<BackgroundTaskId>();
  const listRef = useRef<HTMLUListElement>(null);
  const hasActive = useMemo(() => tasks.some(isActiveTask), [tasks]);
  const now = useTaskClock(hasActive, enabled);
  const focusTaskId = focusTask?.taskId;
  useEffect(() => {
    if (!focusTaskId) return;
    setOpened(focusTaskId);
    const frame = requestAnimationFrame(() =>
      listRef.current
        ?.querySelector(`[data-task-id="${CSS.escape(focusTaskId)}"]`)
        ?.scrollIntoView({ block: "nearest" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [focusTaskId]);
  const ordered = useMemo(() => orderTasks(tasks), [tasks]);
  if (!tasks.length) return <ErrorLine message={error} />;
  return (
    <section
      className="worker-tasks task-reader task-reader-embedded"
      aria-label={t("Background tasks")}
    >
      <ErrorLine message={error} />
      <ul ref={listRef} className="task-reader-list task-reader-embedded-list scroll">
        {ordered.map((task) => (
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
    </section>
  );
}
