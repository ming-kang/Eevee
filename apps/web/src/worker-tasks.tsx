import type { BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import type { TaskOwner, TaskStreamEvent } from "@eevee/protocol/client";
import { ArrowUpRight, ChevronRight, Copy, Square, Terminal } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, useAction, useStream } from "./api.ts";
import { formatBytes } from "./document-text.ts";
import type { Problem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { TaskList } from "./task-list.ts";
import { LinkedOutput, TaskLog } from "./task-log.tsx";
import { showError, showToast } from "./toast.tsx";
import { cleanOutput } from "./transcript.ts";
import { ErrorLine, useCopyFeedback } from "./ui.tsx";
import {
  appendTaskOutput,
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

function TaskTail({
  id,
  projectId,
  owner,
  task,
  onStatus,
  enabled,
}: {
  id: string;
  projectId: ProjectId;
  owner: TaskOwner;
  task: BackgroundTaskRecord;
  onStatus: (task: BackgroundTaskRecord) => void;
  enabled: boolean;
}) {
  const { t } = useI18n();
  const taskId = task.id;
  const [output, setOutput] = useState("");
  const [cut, setCut] = useState(false);
  const [full, setFull] = useState(false);
  const { copy } = useCopyFeedback("Output copied");
  const [ready, setReady] = useState(false);
  const [endError, setEndError] = useState<Problem>();
  const viewport = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  const connect = useCallback(
    (signal: AbortSignal) =>
      api.streamTask(projectId, owner, taskId, {
        signal,
        mode: "tail",
        bytes: TASK_TAIL_LIMIT,
      }),
    [projectId, owner, taskId],
  );
  const receive = useCallback(
    (event: TaskStreamEvent) => {
      switch (event.type) {
        case "snapshot":
          onStatus(event.task);
          setOutput(event.output.text);
          setCut(event.output.fromByte > 0);
          setReady(true);
          break;
        case "status":
          onStatus(event.task);
          break;
        case "chunk":
          setCut((already) => already || event.endByte > TASK_TAIL_LIMIT);
          setOutput((previous) => appendTaskOutput(previous, event.text));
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
    [onStatus],
  );
  const error = useStream(connect, receive, enabled);
  useLayoutEffect(() => {
    void output;
    const element = viewport.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  }, [output]);
  const text = cleanOutput(output);
  return (
    <section id={id} aria-label={t("Task output")}>
      <ErrorLine message={endError || error} />
      <pre
        ref={viewport}
        className="worker-task-tail scroll"
        onScroll={(event) => {
          const element = event.currentTarget;
          pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 12;
        }}
      >
        {text ? <LinkedOutput text={text} /> : t(ready ? "No task output yet." : "Loading…")}
      </pre>
      {text && (
        <div className="worker-task-output-tools">
          {cut && (
            <span>{t("Showing the last {size}", { size: formatBytes(TASK_TAIL_LIMIT) })}</span>
          )}
          <button type="button" className="tab" onClick={() => void copy(text)}>
            {t("Copy output")}
          </button>
          {task.logPath && (
            <button type="button" className="tab" onClick={() => setFull(true)}>
              {t("Full output")}
            </button>
          )}
        </div>
      )}
      {full && (
        <TaskLog projectId={projectId} owner={owner} task={task} close={() => setFull(false)} />
      )}
    </section>
  );
}

function TaskLastLine({
  projectId,
  owner,
  taskId,
  onStatus,
  enabled,
}: {
  projectId: ProjectId;
  owner: TaskOwner;
  taskId: BackgroundTaskId;
  onStatus: (task: BackgroundTaskRecord) => void;
  enabled: boolean;
}) {
  const [output, setOutput] = useState("");
  const connect = useCallback(
    (signal: AbortSignal) =>
      api.streamTask(projectId, owner, taskId, {
        signal,
        mode: "tail",
        bytes: TASK_LAST_LINE_BYTES,
      }),
    [projectId, owner, taskId],
  );
  const receive = useCallback(
    (event: TaskStreamEvent) => {
      switch (event.type) {
        case "snapshot":
          onStatus(event.task);
          setOutput(event.output.text);
          break;
        case "status":
          onStatus(event.task);
          break;
        case "chunk":
          setOutput((previous) => (previous + event.text).slice(-TASK_LAST_LINE_BYTES));
          break;
        case "end":
          return isOutputFinished(event);
      }
      return undefined;
    },
    [onStatus],
  );
  useStream(connect, receive, enabled);
  const line = lastOutputLine(cleanOutput(output));
  if (!line) return null;
  return (
    <div className="worker-task-last" title={line}>
      {line}
    </div>
  );
}

type RunTasksProps = {
  readonly projectId: ProjectId;
  readonly owner: TaskOwner;
  readonly focusTask?: { readonly taskId: BackgroundTaskId };
  readonly enabled?: boolean;
  readonly taskList: TaskList;
  readonly label?: string;
  readonly onOpenTask?: (task: BackgroundTaskRecord) => void;
  readonly liveOutput?: boolean;
};

export function RunTasks({
  projectId,
  owner,
  focusTask,
  enabled = true,
  label,
  onOpenTask,
  liveOutput = true,
  taskList,
}: RunTasksProps) {
  const { t } = useI18n();
  const { tasks, error, update } = taskList;
  const [opened, setOpened] = useState<BackgroundTaskId>();
  const [now, setNow] = useState(Date.now);
  const tailId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const action = useAction();
  const hasActive = tasks.some(isActiveTask);
  useEffect(() => {
    if (!focusTask) return;
    setOpened(focusTask.taskId);
    requestAnimationFrame(() =>
      listRef.current
        ?.querySelector(`[data-task-id="${CSS.escape(focusTask.taskId)}"]`)
        ?.scrollIntoView({ block: "nearest" }),
    );
  }, [focusTask]);
  useEffect(() => {
    if (!hasActive || !enabled) return;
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
    const handleVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    start();
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      stop();
    };
  }, [hasActive, enabled]);
  const ordered = useMemo(() => orderTasks(tasks), [tasks]);
  const heading = label ?? t("Background tasks");
  if (!tasks.length) return <ErrorLine message={error} />;
  return (
    <section className="worker-tasks" aria-label={heading}>
      <h3 className="worker-tasks-heading">
        <Terminal /> {heading}
      </h3>
      <ErrorLine message={action.error || error} />
      <ul ref={listRef} className="worker-tasks-list scroll">
        {ordered.map((task) => (
          <li key={task.id} data-task-id={task.id} data-failed={isFailedTask(task) || undefined}>
            <div className="worker-task-row">
              <button
                className="worker-task-toggle"
                type="button"
                title={task.command}
                aria-expanded={opened === task.id}
                aria-controls={opened === task.id ? tailId : undefined}
                onClick={() => setOpened(opened === task.id ? undefined : task.id)}
              >
                <ChevronRight className={opened === task.id ? "rotate-90" : ""} />
                <code className="truncate">{task.command}</code>
              </button>
              <span className="status" data-status={task.status}>
                {t(TASK_STATUS_LABELS[task.status])}
              </span>
              {task.detached && <span className="worker-task-service">{t("Service")}</span>}
              {task.exitCode !== undefined && !isActiveTask(task) && (
                <span className="tabular-nums text-muted worker-task-exit">
                  {t("Exit code {code}", { code: task.exitCode })}
                </span>
              )}
              <span className="tabular-nums text-muted">{taskElapsed(task, now)}</span>
              {onOpenTask && (
                <button
                  type="button"
                  className="icon worker-task-open"
                  aria-label={`${t("Show task")}: ${task.command}`}
                  title={task.command}
                  onClick={() => onOpenTask(task)}
                >
                  <ArrowUpRight />
                </button>
              )}
              <button
                type="button"
                className="icon worker-task-copy"
                aria-label={t("Copy command")}
                title={t("Copy command")}
                onClick={() =>
                  void navigator.clipboard.writeText(task.command).then(
                    () => showToast("Command copied"),
                    () => showError("Copy failed"),
                  )
                }
              >
                <Copy />
              </button>
              {isActiveTask(task) && (
                <button
                  type="button"
                  className="button worker-task-stop"
                  disabled={action.busy || task.status === "stopping"}
                  onClick={() =>
                    void action.run(async () => {
                      update((await api.killTask(projectId, owner, task.id)).task);
                    })
                  }
                >
                  <Square /> {t("Stop")}
                </button>
              )}
            </div>
            {liveOutput && opened !== task.id && isActiveTask(task) && (
              <TaskLastLine
                projectId={projectId}
                owner={owner}
                taskId={task.id}
                onStatus={update}
                enabled={enabled}
              />
            )}
            {opened === task.id && (
              <TaskTail
                id={tailId}
                projectId={projectId}
                owner={owner}
                task={task}
                onStatus={update}
                enabled={enabled}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
