import type { BackgroundTaskRecord } from "@eevee/protocol";
import type { TaskOwner, TaskStreamEvent } from "@eevee/protocol/client";
import { ArrowUpRight, ChevronRight, Copy, Square, Terminal } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, useAction, useStream } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { useProjectSignal } from "./project-events.tsx";
import { routerTaskEvent, ticketEventsTouchTasks } from "./project-events-core.ts";
import { showToast } from "./toast.tsx";
import { cleanOutput } from "./transcript.ts";
import { ErrorLine } from "./ui.tsx";
import {
  appendTaskOutput,
  isActiveTask,
  isFailedTask,
  lastOutputLine,
  mergeTaskList,
  orderTasks,
  TASK_LAST_LINE_BYTES,
  TASK_TAIL_LIMIT,
  taskElapsed,
} from "./worker-tasks-core.ts";

function TaskTail({
  id,
  projectId,
  owner,
  taskId,
  onStatus,
  enabled,
}: {
  id: string;
  projectId: string;
  owner: TaskOwner;
  taskId: string;
  onStatus: (task: BackgroundTaskRecord) => void;
  enabled: boolean;
}) {
  const { t } = useI18n();
  const [output, setOutput] = useState("");
  const [ready, setReady] = useState(false);
  const [endError, setEndError] = useState("");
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
          setReady(true);
          break;
        case "status":
          onStatus(event.task);
          break;
        case "chunk":
          setOutput((previous) => appendTaskOutput(previous, event.text));
          break;
        case "end":
          if (event.reason === "failed") setEndError(event.message ?? "");
          return true;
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
        {cleanOutput(output) || t(ready ? "No task output yet." : "Loading…")}
      </pre>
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
  projectId: string;
  owner: TaskOwner;
  taskId: string;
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
          return true;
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

export function RunTasks({
  projectId,
  owner,
  focusTask,
  enabled = true,
  providedTasks,
  label,
  onOpenTask,
  liveOutput = true,
}: {
  projectId: string;
  owner: TaskOwner;
  focusTask?: { readonly taskId: string };
  enabled?: boolean;
  providedTasks?: readonly BackgroundTaskRecord[];
  label?: string;
  onOpenTask?: (task: BackgroundTaskRecord) => void;
  liveOutput?: boolean;
}) {
  const { t } = useI18n();
  const controlled = providedTasks !== undefined;
  const [tasks, setTasks] = useState<BackgroundTaskRecord[]>([...(providedTasks ?? [])]);
  const [opened, setOpened] = useState<string>();
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const [refresh, setRefresh] = useState(0);
  const tailId = useId();
  const list = useRef<HTMLUListElement>(null);
  const action = useAction();
  const hasActive = tasks.some(isActiveTask);
  useProjectSignal((signal) => {
    if (!enabled || controlled) return;
    if (
      signal.type === "snapshot" ||
      (owner.kind === "router"
        ? routerTaskEvent(signal.event)
        : ticketEventsTouchTasks(signal.event, owner.ticketId, owner.conversationId))
    )
      setRefresh((value) => value + 1);
  });
  useEffect(() => {
    if (providedTasks !== undefined) {
      setTasks((previous) => mergeTaskList(previous, providedTasks));
    }
  }, [providedTasks]);
  useEffect(() => {
    void refresh;
    if (!enabled || controlled) return;
    const abort = new AbortController();
    api.listTasks(projectId, owner, { signal: abort.signal }).then(
      (result) => {
        if (abort.signal.aborted) return;
        setTasks((previous) => mergeTaskList(previous, result.tasks));
        setError("");
      },
      (cause) => {
        if (!abort.signal.aborted) setError(errorMessage(cause));
      },
    );
    return () => abort.abort();
  }, [refresh, projectId, owner, enabled, controlled]);
  useEffect(() => {
    if (!focusTask) return;
    setOpened(focusTask.taskId);
    requestAnimationFrame(() =>
      list.current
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
  const update = useCallback((next: BackgroundTaskRecord) => {
    setTasks((current) =>
      current.map((task) =>
        task.id === next.id && (isActiveTask(task) || !isActiveTask(next)) ? next : task,
      ),
    );
  }, []);
  const ordered = useMemo(() => orderTasks(tasks), [tasks]);
  const heading = label ?? t("Background tasks");
  if (!tasks.length) return <ErrorLine message={error} />;
  return (
    <section className="worker-tasks" aria-label={heading}>
      <h3 className="worker-tasks-heading">
        <Terminal /> {heading}
      </h3>
      <ErrorLine message={action.error || error} />
      <ul ref={list} className="worker-tasks-list scroll">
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
                {t(task.status)}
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
                    () => showToast("Copy failed"),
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
                taskId={task.id}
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
