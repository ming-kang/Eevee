import type { BackgroundTaskRecord } from "@eevee/protocol";
import type { TaskStreamEvent } from "@eevee/protocol/client";
import { ChevronRight, Square, Terminal } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, errorMessage, useAction, useStream } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { cleanOutput } from "./transcript.ts";
import { ErrorLine } from "./ui.tsx";
import {
  appendTaskOutput,
  isActiveTask,
  TASK_TAIL_LIMIT,
  taskElapsed,
} from "./worker-tasks-core.ts";

function TaskTail({
  id,
  projectId,
  workerId,
  taskId,
  onStatus,
}: {
  id: string;
  projectId: string;
  workerId: string;
  taskId: string;
  onStatus: (task: BackgroundTaskRecord) => void;
}) {
  const { t } = useI18n();
  const [output, setOutput] = useState("");
  const [ready, setReady] = useState(false);
  const [endError, setEndError] = useState("");
  const viewport = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  const connect = useCallback(
    (signal: AbortSignal) =>
      api.streamWorkerTask(projectId, workerId, taskId, {
        signal,
        mode: "tail",
        bytes: TASK_TAIL_LIMIT,
      }),
    [projectId, workerId, taskId],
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
  const error = useStream(connect, receive);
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

export function WorkerTasks({
  projectId,
  workerId,
  workerActive,
}: {
  projectId: string;
  workerId: string;
  workerActive: boolean;
}) {
  const { t } = useI18n();
  const [tasks, setTasks] = useState<BackgroundTaskRecord[]>([]);
  const [opened, setOpened] = useState<string>();
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const tailId = useId();
  const action = useAction();
  const hasActive = tasks.some(isActiveTask);
  const poll = workerActive || hasActive;
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    async function refresh() {
      if (inFlight || abort.signal.aborted) return;
      inFlight = true;
      try {
        const result = await api.listWorkerTasks(projectId, workerId, { signal: abort.signal });
        if (abort.signal.aborted) return;
        setTasks((previous) =>
          result.tasks.map((task) => {
            const current = previous.find(({ id }) => id === task.id);
            return current && !isActiveTask(current) && isActiveTask(task) ? current : task;
          }),
        );
        setError("");
      } catch (cause) {
        if (!abort.signal.aborted) setError(errorMessage(cause));
      } finally {
        inFlight = false;
      }
      if (poll && !abort.signal.aborted && !document.hidden) {
        timer = setTimeout(refresh, 2000);
      }
    }
    function handleVisibility() {
      if (document.hidden) {
        clearTimeout(timer);
        timer = undefined;
      } else if (poll && !abort.signal.aborted) {
        clearTimeout(timer);
        void refresh();
      }
    }
    document.addEventListener("visibilitychange", handleVisibility);
    void refresh();
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      abort.abort();
      clearTimeout(timer);
    };
  }, [poll, projectId, workerId]);
  useEffect(() => {
    if (!hasActive) return;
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
  }, [hasActive]);
  const update = useCallback((next: BackgroundTaskRecord) => {
    setTasks((current) =>
      current.map((task) =>
        task.id === next.id && (isActiveTask(task) || !isActiveTask(next)) ? next : task,
      ),
    );
  }, []);
  if (!tasks.length) return <ErrorLine message={error} />;
  return (
    <section className="worker-tasks" aria-label={t("Background tasks")}>
      <h3 className="worker-tasks-heading">
        <Terminal /> {t("Background tasks")}
      </h3>
      <ErrorLine message={action.error || error} />
      <ul className="worker-tasks-list scroll">
        {tasks.map((task) => (
          <li key={task.id}>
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
              <span className="tabular-nums text-muted">{taskElapsed(task, now)}</span>
              {isActiveTask(task) && (
                <button
                  type="button"
                  className="button worker-task-stop"
                  disabled={action.busy || task.status === "stopping"}
                  onClick={() =>
                    void action.run(async () => {
                      update((await api.killWorkerTask(projectId, workerId, task.id)).task);
                    })
                  }
                >
                  <Square /> {t("Stop")}
                </button>
              )}
            </div>
            {opened === task.id && (
              <TaskTail
                id={tailId}
                projectId={projectId}
                workerId={workerId}
                taskId={task.id}
                onStatus={update}
              />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
