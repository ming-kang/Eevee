import type { AgentRef, BackgroundTaskId } from "@eevee/protocol";
import { SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocale } from "../../i18n.ts";
import { navigate, subscribeRoute } from "../../router-store.ts";
import { useTaskList } from "../../store/task-list.ts";
import { Button } from "../../ui/index.ts";
import type { TasksHeaderButtonProps } from "../contracts.ts";
import { labels } from "./labels.ts";
import { expandTasks, TaskManager } from "./TasksSurface.tsx";
import { taskTarget } from "./task-output.ts";

type Props = TasksHeaderButtonProps & { owner?: AgentRef; active?: boolean };

export function TasksHeaderButton({ projectId, owner, active = true }: Props) {
  const t = labels[useLocale()];
  const [open, setOpen] = useState(false);
  const [taskId, select] = useState<BackgroundTaskId>();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const id = useId();
  const { activeTasks, error } = useTaskList(projectId, owner, { active, activeOnly: true });
  const count = activeTasks.length;
  const name = owner?.kind === "worker" ? t.workerTasks(owner.workerId) : t.title;
  const title = count ? `${name} · ${t.activeCount(count)}` : name;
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
      if (event.target instanceof Element && event.target.closest("dialog.tk-confirm")) return;
      if (
        event.target instanceof Node &&
        !dialog.current?.contains(event.target) &&
        !trigger.current?.contains(event.target)
      )
        setOpen(false);
    }
    function handleEscape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector("dialog.tk-confirm[open]")
      )
        return;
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

  function expand() {
    close();
    expandTasks.dispatchEvent(new Event("expand"));
    navigate(taskTarget(projectId, owner, taskId));
  }

  return (
    <>
      <Button
        ref={trigger}
        className="tk-trigger"
        data-owner={owner?.kind ?? "project"}
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={open && active}
        aria-controls={open && active ? id : undefined}
        data-error={error !== undefined}
        onClick={() => {
          if (open) close();
          else {
            select(undefined);
            setOpen(true);
          }
        }}
      >
        <SquareTerminal size={17} aria-hidden="true" />
        <span className="tk-trigger-label">{t.title}</span>
        {count > 0 && <span className="tk-number">{count}</span>}
      </Button>
      {open &&
        active &&
        createPortal(
          <div
            className="ui-popover tk-popover"
            id={id}
            ref={dialog}
            role="dialog"
            aria-label={title}
          >
            <TaskManager
              projectId={projectId}
              owner={owner}
              taskId={taskId}
              select={select}
              popup={{ close, expand }}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
