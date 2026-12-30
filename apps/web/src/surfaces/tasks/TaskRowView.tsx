import { type BackgroundTaskRecord, isActiveTaskStatus } from "@eevee/protocol";
import { useMemo, useSyncExternalStore } from "react";
import { useLocale } from "../../i18n.ts";
import type { OwnedTask } from "../../store/task-list.ts";
import { TaskStatusIcon, taskStatusLabel } from "../../ui/index.ts";
import { timeTaken } from "./task-output.ts";
import { commandDisplayLabel, taskResultMeta } from "./task-view.ts";
import "./tasks.css";

const clocks = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval>;

function subscribeClock(tick: () => void) {
  if (!clocks.size) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const notify of clocks) notify();
    }, 1000);
  }
  clocks.add(tick);
  return () => {
    clocks.delete(tick);
    if (!clocks.size) clearInterval(timer);
  };
}

export function RunningTime({ task }: { task: BackgroundTaskRecord }) {
  const current = useSyncExternalStore(subscribeClock, () => now);
  return <span>{taskResultMeta(task, current).duration}</span>;
}

function CommandLabel({ command }: { command: string }) {
  const label = useMemo(() => Array.from(commandDisplayLabel(command)), [command]);
  const split = label.length > 20 ? label.length - 9 : label.length;
  return (
    <span className="tk-command-label">
      <span>{label.slice(0, split).join("")}</span>
      {split < label.length && <span>{label.slice(split).join("")}</span>}
    </span>
  );
}

export function TaskRowView({ task, open }: { task: OwnedTask; open: () => void }) {
  const locale = useLocale();
  const status = taskStatusLabel(task.status, locale);
  const owner = task.owner.kind === "worker" ? task.owner.workerId : "Router";
  return (
    <button
      className="tk-row"
      type="button"
      data-task-id={task.id}
      data-status={task.status}
      title={`${task.id} · ${status} · ${owner}\n${task.command}`}
      onClick={open}
    >
      <TaskStatusIcon status={task.status} size={16} />
      <CommandLabel command={task.command} />
      <span className="tk-owner">{owner}</span>
      {isActiveTaskStatus(task.status) ? (
        <RunningTime task={task} />
      ) : (
        <span>{timeTaken(task, locale)}</span>
      )}
    </button>
  );
}
