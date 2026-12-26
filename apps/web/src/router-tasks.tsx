import type { BackgroundTaskId, ProjectId } from "@eevee/protocol";
import type { TaskOwner } from "@eevee/protocol/client";
import { ChevronRight, SquareTerminal } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { useNow } from "./project-events.tsx";
import { recentTasks, stripSummary } from "./project-events-core.ts";
import { useTaskList } from "./task-list.ts";
import { RunTasks } from "./worker-tasks.tsx";

export const ROUTER_OWNER: TaskOwner = { kind: "router" };
const PRUNE_TICK_MS = 30_000;

export function RouterTaskStrip({
  projectId,
  focus,
}: {
  projectId: ProjectId;
  focus?: { readonly taskId: BackgroundTaskId; readonly at: number };
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const now = useNow(PRUNE_TICK_MS);
  const listId = useId();
  const taskList = useTaskList({ projectId, owner: ROUTER_OWNER });
  useEffect(() => {
    if (focus) setOpen(true);
  }, [focus]);
  const visible = useMemo(() => recentTasks(taskList.tasks, now), [taskList.tasks, now]);
  if (!visible.length && !focus) return null;
  const summary = stripSummary(visible);
  const latest = visible.at(-1);
  return (
    <section className="router-tasks" aria-label={t("Router background tasks")}>
      <button
        type="button"
        className="router-tasks-bar"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight className={open ? "rotate-90" : ""} />
        <SquareTerminal aria-hidden="true" />
        <span
          className="router-tasks-count"
          data-failed={summary.label === "{count} failed" || undefined}
        >
          {t(summary.label, { count: summary.count })}
        </span>
        {latest && <code className="truncate">{latest.command}</code>}
      </button>
      {open && (
        <div id={listId}>
          <RunTasks
            projectId={projectId}
            owner={ROUTER_OWNER}
            focusTask={focus}
            taskList={taskList}
          />
        </div>
      )}
    </section>
  );
}
