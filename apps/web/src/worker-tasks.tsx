import type { BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import type { TaskOwner, TaskStreamEvent } from "@eevee/protocol/client";
import { ArrowUpRight, ChevronRight, Square, Terminal } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, useAction, useStream } from "./api.ts";
import { CopyButton } from "./copy-button.tsx";
import { copyText } from "./copy-text.ts";
import { formatBytes } from "./document-text.ts";
import type { Problem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { TaskList } from "./task-list.ts";
import { LinkedOutput, TaskLog } from "./task-log.tsx";
import { cleanOutput } from "./transcript-tools.ts";
import { ErrorLine } from "./ui.tsx";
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

type TaskStream = {
  projectId: ProjectId;
  owner: TaskOwner;
  taskId: BackgroundTaskId;
  onStatus: (task: BackgroundTaskRecord) => void;
  enabled: boolean;
};

function useTaskOutput({ projectId, owner, taskId, onStatus, enabled }: TaskStream, bytes: number) {
  const [output, setOutput] = useState<{ text: string; cut: boolean }>();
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
          setOutput({ text: event.output.text, cut: event.output.fromByte > 0 });
          break;
        case "status":
          onStatus(event.task);
          break;
        case "chunk":
          setOutput((previous) => ({
            text: appendTaskOutput(previous?.text ?? "", event.text, bytes),
            cut: previous?.cut || event.endByte > bytes,
          }));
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
  const error = useStream(connect, receive, enabled);
  return { output, error: endError || error };
}

function TaskTail({
  id,
  task,
  ...stream
}: { id: string; task: BackgroundTaskRecord } & Omit<TaskStream, "taskId">) {
  const { t } = useI18n();
  const { projectId, owner } = stream;
  const { output, error } = useTaskOutput({ ...stream, taskId: task.id }, TASK_TAIL_LIMIT);
  const [full, setFull] = useState(false);
  const viewport = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    void output;
    const element = viewport.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  }, [output]);
  const text = cleanOutput(output?.text ?? "");
  return (
    <section id={id} aria-label={t("Task output")}>
      <ErrorLine message={error} />
      <pre
        ref={viewport}
        className="worker-task-tail scroll"
        onScroll={(event) => {
          const element = event.currentTarget;
          pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 12;
        }}
      >
        {text ? <LinkedOutput text={text} /> : t(output ? "No task output yet." : "Loading…")}
      </pre>
      {text && (
        <div className="worker-task-output-tools">
          {output?.cut && (
            <span>{t("Showing the last {size}", { size: formatBytes(TASK_TAIL_LIMIT) })}</span>
          )}
          <button
            type="button"
            className="tab"
            onClick={() => void copyText(text, "Output copied")}
          >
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

function TaskLastLine(stream: TaskStream) {
  const { output } = useTaskOutput(stream, TASK_LAST_LINE_BYTES);
  const line = lastOutputLine(cleanOutput(output?.text ?? ""));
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
  readonly hideLabel?: boolean;
  readonly onOpenTask?: (task: BackgroundTaskRecord) => void;
  readonly liveOutput?: boolean;
};

export function RunTasks({
  projectId,
  owner,
  focusTask,
  enabled = true,
  label,
  hideLabel = false,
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
      {!hideLabel && (
        <h3 className="worker-tasks-heading">
          <Terminal /> {heading}
        </h3>
      )}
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
              {!!task.exitCode && !isActiveTask(task) && (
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
                  title={t("Show task")}
                  onClick={() => onOpenTask(task)}
                >
                  <ArrowUpRight />
                </button>
              )}
              <CopyButton
                label="Copy command"
                text={task.command}
                className="icon worker-task-copy"
              />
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
