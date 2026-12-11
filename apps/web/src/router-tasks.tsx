import type { TaskOwner } from "@eevee/protocol/client";
import { ChevronRight, SquareTerminal } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { api } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { useNow, useProjectSignal } from "./project-events.tsx";
import {
  pruneStripTasks,
  routerStripTasks,
  type StripTask,
  seedStripTasks,
  stripSummary,
} from "./project-events-core.ts";
import { RunTasks } from "./worker-tasks.tsx";

const ROUTER_OWNER: TaskOwner = { kind: "router" };
const PRUNE_TICK_MS = 30_000;

export function RouterTaskStrip({
  projectId,
  focus,
}: {
  projectId: string;
  focus?: { readonly taskId: string; readonly at: number };
}) {
  const { t } = useI18n();
  const [tasks, setTasks] = useState<StripTask[]>([]);
  const [open, setOpen] = useState(false);
  const now = useNow(PRUNE_TICK_MS);
  const listId = useId();
  useEffect(() => {
    const controller = new AbortController();
    api.listTasks(projectId, ROUTER_OWNER, { signal: controller.signal }).then(
      (result) => {
        if (!controller.signal.aborted)
          setTasks((current) => seedStripTasks(current, result.tasks, Date.now()));
      },
      () => {},
    );
    return () => controller.abort();
  }, [projectId]);
  useProjectSignal((signal) => {
    if (signal.type === "event") {
      const { event } = signal;
      setTasks((current) => routerStripTasks(current, event, Date.now()));
    }
  });
  useEffect(() => {
    if (focus) setOpen(true);
  }, [focus]);
  const visible = useMemo(() => pruneStripTasks(tasks, now), [tasks, now]);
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
          <RunTasks projectId={projectId} owner={ROUTER_OWNER} focusTask={focus} />
        </div>
      )}
    </section>
  );
}
