import { API_PREFIX, type BackgroundTaskRecord, type ProjectId } from "@eevee/protocol";
import { type TaskOwner, taskLogPath } from "@eevee/protocol/client";
import { Download } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { LargeTextPreview } from "./large-text-preview.tsx";
import { cleanOutput } from "./transcript.ts";
import { Dialog, ErrorLine } from "./ui.tsx";
import { isActiveTask, splitOutputLinks } from "./worker-tasks-core.ts";

const FOLLOW_MS = 2000;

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

export function TaskLog({
  projectId,
  owner,
  task,
  close,
}: {
  projectId: ProjectId;
  owner: TaskOwner;
  task: BackgroundTaskRecord;
  close: () => void;
}) {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const active = isActiveTask(task);
  useEffect(() => {
    if (!active) {
      setRevision((value) => value + 1);
      return;
    }
    const timer = setInterval(() => {
      if (!document.hidden) setRevision((value) => value + 1);
    }, FOLLOW_MS);
    return () => clearInterval(timer);
  }, [active]);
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
        <a className="button" href={url} download={`${task.id}.log`}>
          <Download /> {t("Download log")}
        </a>
      </div>
      <LargeTextPreview
        url={url}
        size={0}
        revision={revision}
        wrap
        start="last"
        label="{size} · Part {page} of {count}"
        render={(text) =>
          text ? <LinkedOutput text={cleanOutput(text)} /> : t("No task output yet.")
        }
        failed={problem}
        unreadable={problem}
      />
    </Dialog>
  );
}
