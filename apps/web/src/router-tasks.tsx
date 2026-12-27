import type { AgentRef, BackgroundTaskId, ProjectId } from "@eevee/protocol";
import { SquareTerminal, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";
import { useI18n } from "./i18n.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { useNow } from "./project-events.tsx";
import { routerTaskIndicator, routerTaskIndicatorLabel } from "./project-events-core.ts";
import { useTaskList } from "./task-list.ts";
import { ErrorLine } from "./ui.tsx";
import { RunTasks } from "./worker-tasks.tsx";

export const ROUTER_OWNER: AgentRef = { kind: "router" };
const PRUNE_TICK_MS = 30_000;
const POPOVER_WIDTH = 386;

export function RouterTasksButton({
  projectId,
  focus,
  hidden = false,
}: {
  projectId: ProjectId;
  focus?: { readonly taskId: BackgroundTaskId; readonly at: number };
  hidden?: boolean;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover<HTMLElement>(
    "down",
    POPOVER_WIDTH,
    180,
    "end",
  );
  const panelId = useId();
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const taskList = useTaskList({ projectId, owner: ROUTER_OWNER, enabled: !hidden });
  const now = useNow(PRUNE_TICK_MS);
  const indicator = useMemo(() => routerTaskIndicator(taskList.tasks, now), [taskList.tasks, now]);
  const label = routerTaskIndicatorLabel(indicator, t);

  useEffect(() => {
    if (focus) setOpen(true);
  }, [focus, setOpen]);
  useEffect(() => {
    if (hidden && open) setOpen(false);
  }, [hidden, open, setOpen]);
  useLayoutEffect(() => {
    if (open) titleRef.current?.focus({ preventScroll: true });
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="router-tasks-trigger icon"
        data-tone={indicator.tone}
        data-failed={indicator.recentFailedCount > 0 || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={label}
        title={label}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <SquareTerminal aria-hidden="true" />
        {indicator.activeCount > 0 && (
          <span className="router-tasks-count" aria-hidden="true">
            {indicator.activeCount}
          </span>
        )}
      </button>
      {open && (
        <section
          id={panelId}
          ref={popover}
          popover="manual"
          role="dialog"
          aria-labelledby={titleId}
          className="picker-surface picker-popover router-tasks-popover"
          style={position}
        >
          <div className="router-tasks-head">
            <h2 id={titleId} ref={titleRef} tabIndex={-1}>
              {t("Background tasks")}
            </h2>
            <button
              type="button"
              className="icon"
              aria-label={t("Close")}
              title={t("Close")}
              onClick={() => close(true)}
            >
              <X />
            </button>
          </div>
          <div className="router-tasks-body scroll">
            {taskList.tasks.length ? (
              <RunTasks
                projectId={projectId}
                owner={ROUTER_OWNER}
                focusTask={focus}
                enabled={!hidden}
                taskList={taskList}
                label={t("Router background tasks")}
                hideLabel
              />
            ) : (
              <>
                <ErrorLine message={taskList.error} />
                <p className="router-tasks-empty">{t("No background tasks.")}</p>
              </>
            )}
          </div>
        </section>
      )}
    </>
  );
}
