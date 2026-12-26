import {
  type AgentRef,
  API_PREFIX,
  type BackgroundTaskRecord,
  type ProjectId,
} from "@eevee/protocol";
import { type TaskStreamEvent, taskLogPath } from "@eevee/protocol/client";
import { Download, RefreshCw } from "lucide-react";
import { Fragment, useCallback, useLayoutEffect, useRef, useState } from "react";
import { api, useStream } from "./api.ts";
import { formatBytes } from "./document-text.ts";
import { useI18n } from "./i18n.tsx";
import { LargeTextPreview } from "./large-text-preview.tsx";
import {
  INITIAL_TASK_LOG_STATE,
  reduceTaskLogState,
  TASK_LOG_STREAM_BYTES,
} from "./task-log-core.ts";
import { cleanOutput } from "./transcript-tools.ts";
import { Dialog, ErrorLine, Loading } from "./ui.tsx";
import { isOutputFinished, splitOutputLinks } from "./worker-tasks-core.ts";

export function LinkedOutput({ text }: { text: string }) {
  let at = 0;
  return splitOutputLinks(text).map((part) => {
    const key = at;
    at += part.text.length;
    return part.href ? (
      <a key={key} href={part.href} target="_blank" rel="noreferrer">
        {part.text}
      </a>
    ) : (
      <Fragment key={key}>{part.text}</Fragment>
    );
  });
}

const PINNED_PX = 12;

function LiveTaskLogTail({
  projectId,
  owner,
  taskId,
}: {
  projectId: ProjectId;
  owner: AgentRef;
  taskId: BackgroundTaskRecord["id"];
}) {
  const { t } = useI18n();
  const [state, setState] = useState(INITIAL_TASK_LOG_STATE);
  const [loaded, setLoaded] = useState(false);
  const view = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const connect = useCallback(
    (signal: AbortSignal) =>
      api.streamTask(projectId, owner, taskId, {
        signal,
        mode: "tail",
        bytes: TASK_LOG_STREAM_BYTES,
      }),
    [projectId, owner, taskId],
  );
  const receive = useCallback((event: TaskStreamEvent) => {
    setLoaded(true);
    setState((previous) => reduceTaskLogState(previous, event));
    return event.type === "end" ? isOutputFinished(event) : undefined;
  }, []);
  const streamError = useStream(connect, receive, true);
  useLayoutEffect(() => {
    void state.text;
    void loaded;
    const element = view.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  }, [state.text, loaded]);

  if (!loaded && !streamError) return <Loading />;
  return (
    <div className="large-text">
      <div className="large-text-bar" role="status">
        <span>{formatBytes(state.totalBytes)}</span>
      </div>
      <ErrorLine
        message={
          state.failed
            ? { text: "The output of this task stopped before it finished." }
            : streamError
        }
      />
      <div
        className="scroll large-text-body"
        ref={view}
        onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
          pinned.current = scrollHeight - scrollTop - clientHeight < PINNED_PX;
        }}
      >
        <pre data-wrap="true">
          {state.text ? <LinkedOutput text={cleanOutput(state.text)} /> : t("No task output yet.")}
        </pre>
      </div>
    </div>
  );
}

export function TaskLog({
  projectId,
  owner,
  task,
  close,
}: {
  projectId: ProjectId;
  owner: AgentRef;
  task: BackgroundTaskRecord;
  close: () => void;
}) {
  const { t } = useI18n();
  const [pages, setPages] = useState(false);
  const [liveSession, setLiveSession] = useState(0);
  const [pageRevision, setPageRevision] = useState(0);
  const url = `${API_PREFIX}${taskLogPath(projectId, owner, task.id)}`;
  const problem = (
    <ErrorLine message={t("The output of this background task is no longer kept.")} />
  );
  return (
    <Dialog title={t("Full output")} onClose={close} className="task-log">
      <div className="task-log-head">
        <code className="truncate" title={task.command}>
          {task.command}
        </code>
        <div className="task-log-actions">
          <button type="button" className="button" onClick={() => setPages((value) => !value)}>
            {pages ? t("Live output") : t("Browse log pages")}
          </button>
          <button
            type="button"
            className="button"
            onClick={() =>
              pages ? setPageRevision((value) => value + 1) : setLiveSession((value) => value + 1)
            }
          >
            <RefreshCw /> {t("Refresh log")}
          </button>
          <a className="button" href={url} download={`${task.id}.log`}>
            <Download /> {t("Download log")}
          </a>
        </div>
      </div>
      {pages ? (
        <LargeTextPreview
          url={url}
          size={0}
          revision={pageRevision}
          wrap
          start="last"
          render={(text) =>
            text ? <LinkedOutput text={cleanOutput(text)} /> : t("No task output yet.")
          }
          failed={problem}
          unreadable={problem}
        />
      ) : (
        <LiveTaskLogTail
          key={`${projectId}:${task.id}:${liveSession}`}
          projectId={projectId}
          owner={owner}
          taskId={task.id}
        />
      )}
    </Dialog>
  );
}
