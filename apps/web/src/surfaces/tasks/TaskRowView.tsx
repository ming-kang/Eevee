import {
  type BackgroundTaskId,
  type BackgroundTaskRecord,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
} from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useId, useMemo, useSyncExternalStore } from "react";
import { useLocale } from "../../i18n.ts";
import { TaskStatusIcon, taskStatusLabel } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { timeTaken } from "./task-output.ts";
import { commandDisplayLabel, taskResultMeta } from "./task-view.ts";
import "./tasks.css";

type SelectTask = (task: BackgroundTaskRecord) => void;
type RowProps = { task: BackgroundTaskRecord } & (
  | { onJump: SelectTask }
  | {
      onToggle: SelectTask;
      expanded: boolean;
      children?: ReactNode;
    }
);

export function focusOpenTask(id: BackgroundTaskId) {
  const button = document.getElementById(`tk-${id}`);
  button?.scrollIntoView({ block: "nearest" });
  button?.focus({ preventScroll: true });
}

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

function RunningTime({ task }: { task: BackgroundTaskRecord }) {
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

export function TaskRowView(props: RowProps) {
  const { task } = props;
  const locale = useLocale();
  const detailId = useId();
  const result = taskResultMeta(task);
  const failed = FAILED_TASK_STATUSES.has(task.status);
  const error = failed && task.error?.trim().split(/[\r\n]/, 1)[0];
  const status = taskStatusLabel(task.status, locale);
  const duration = timeTaken(task, locale);
  const problem = result.kind === "exitCode" ? labels[locale].exitCode(result.exitCode) : status;
  const inline = "onToggle" in props;
  const select = inline ? props.onToggle : props.onJump;
  const expanded = inline ? props.expanded : undefined;
  return (
    <div className="tk-row" data-task={task.id} data-status={task.status} data-failed={failed}>
      <button
        id={expanded ? `tk-${task.id}` : undefined}
        className="tk-row-head"
        type="button"
        title={task.command}
        aria-expanded={expanded}
        aria-controls={expanded ? detailId : undefined}
        onClick={() => select(task)}
      >
        <TaskStatusIcon status={task.status} size={16} />
        <span className="tk-info">
          <CommandLabel command={task.command} />
          <span className="tk-secondary">
            {failed ? (
              <span className="tk-reason" title={task.error}>
                {problem} · {error || task.id}
              </span>
            ) : (
              <>
                <span className="tk-id">{task.id}</span>
                {isActiveTaskStatus(task.status) && <RunningTime task={task} />}
                {task.status === "cancelled" && duration && <span>{status}</span>}
              </>
            )}
          </span>
        </span>
        <span className="tk-result" data-kind={result.kind}>
          {duration ?? (result.kind === "statusLabel" ? status : undefined)}
          {inline && <ChevronRight className="tk-chevron" size={15} aria-hidden="true" />}
        </span>
      </button>
      {inline && props.expanded && (
        <div className="tk-detail" id={detailId}>
          {props.children}
        </div>
      )}
    </div>
  );
}
