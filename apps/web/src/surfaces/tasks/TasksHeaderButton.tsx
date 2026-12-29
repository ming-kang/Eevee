import type { AgentRef, BackgroundTaskRecord } from "@eevee/protocol";
import { ArrowUpRight, SquareTerminal, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocale } from "../../i18n.ts";
import { getRoute, navigate, subscribeRoute } from "../../router-store.ts";
import { useTasks } from "../../store/tasks-store.ts";
import { Button, EmptyState, ErrorBanner, IconButton, Spinner } from "../../ui/index.ts";
import type { TasksHeaderButtonProps } from "../contracts.ts";
import { labels } from "./labels.ts";
import { focusOpenTask, TaskRowView } from "./TaskRowView.tsx";
import { taskTarget } from "./task-output.ts";
import { popoverTasks } from "./task-view.ts";

type Props = TasksHeaderButtonProps & { owner?: AgentRef; active?: boolean };

export function TasksHeaderButton({ projectId, owner = { kind: "router" }, active = true }: Props) {
  const t = labels[useLocale()];
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const viewAll = useRef<HTMLButtonElement>(null);
  const id = useId();
  const { activeTasks, finishedTasks, error, refresh, loaded } = useTasks(projectId, owner, {
    active,
  });
  const count = activeTasks.length;
  const name = owner.kind === "worker" ? t.workerTasks(owner.workerId) : t.title;
  const title = count ? `${name} · ${t.activeCount(count)}` : name;
  const preview = popoverTasks(activeTasks, finishedTasks);
  const rows = [...preview.active, ...preview.recent];

  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    if (!open || !active) return;
    function place() {
      const rect = trigger.current?.getBoundingClientRect();
      const node = dialog.current;
      if (!rect || !node) return;
      node.style.setProperty("--tk-top", `${rect.bottom + 6}px`);
      node.style.left = `${Math.max(8, Math.min(rect.right, innerWidth - 8) - node.offsetWidth)}px`;
    }
    place();
    viewAll.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    if (trigger.current?.parentElement) observer.observe(trigger.current.parentElement);
    if (trigger.current) observer.observe(trigger.current);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [open, active]);

  useEffect(() => {
    if (!open || !active) return;
    function outside(event: Event) {
      if (
        event.target instanceof Node &&
        !dialog.current?.contains(event.target) &&
        !trigger.current?.contains(event.target)
      ) {
        if (event.type === "pointerdown") close();
        else setOpen(false);
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      close();
    }
    const unsubscribe = subscribeRoute(() => setOpen(false));
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      unsubscribe();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [open, active, close]);

  function jump(task?: BackgroundTaskRecord) {
    close();
    if (task && getRoute().taskId === task.id) focusOpenTask(task.id);
    navigate(taskTarget(projectId, owner, task?.id));
  }

  return (
    <>
      <Button
        ref={trigger}
        className="tk-trigger"
        data-owner={owner.kind}
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={open && active}
        aria-controls={open && active ? id : undefined}
        data-error={error !== undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <SquareTerminal size={17} aria-hidden="true" />
        <span className="tk-trigger-label">{t.title}</span>
        {count > 0 && <span className="tk-number">{count}</span>}
      </Button>
      {open &&
        active &&
        createPortal(
          <div className="tk-popover" id={id} ref={dialog} role="dialog" aria-label={title}>
            <div className="tk-menu-title">
              <span>{owner.kind === "worker" ? name : t.recentTasks}</span>
              {count > 0 && <span>{t.activeCount(count)}</span>}
              <Button ref={viewAll} className="tk-view-all" size="sm" onClick={() => jump()}>
                {t.viewAll}
                <ArrowUpRight size={13} />
              </Button>
              <IconButton size="sm" aria-label={t.close} onClick={close}>
                <X size={14} />
              </IconButton>
            </div>
            <div className="tk-scroll">
              {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
              {!loaded && error === undefined && <Spinner />}
              {loaded && !rows.length && error === undefined && <EmptyState title={t.noTasks} />}
              {rows.map((task) => (
                <TaskRowView key={task.id} task={task} onJump={jump} />
              ))}
              {preview.hiddenActive > 0 && (
                <div className="tk-more">{t.moreActive(preview.hiddenActive)}</div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
