import type { BackgroundTaskStatus, TicketWorkerActivity } from "@eevee/protocol";
import {
  Circle,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CirclePause,
  CircleStop,
  CircleX,
  Clock3,
  LoaderCircle,
  type LucideIcon,
  TimerOff,
} from "lucide-react";
import { type Locale, useLocale } from "../i18n.ts";

type Status = {
  icon: LucideIcon;
  tone: "accent" | "text-tertiary" | "danger" | "warning" | "success";
  "zh-CN": string;
  en: string;
};
const queued = { icon: Clock3, tone: "text-tertiary", "zh-CN": "排队中", en: "Queued" } as const;
const running = { icon: LoaderCircle, tone: "accent", "zh-CN": "运行中", en: "Running" } as const;
const failed = { icon: CircleX, tone: "danger", "zh-CN": "失败", en: "Failed" } as const;

const tasks = {
  queued,
  running,
  failed,
  stopping: { icon: CircleStop, tone: "warning", "zh-CN": "停止中", en: "Stopping" },
  completed: { icon: CircleCheck, tone: "success", "zh-CN": "已完成", en: "Completed" },
  timed_out: { icon: TimerOff, tone: "warning", "zh-CN": "已超时", en: "Timed out" },
  interrupted: { icon: CirclePause, tone: "warning", "zh-CN": "已中断", en: "Interrupted" },
  cancelled: { icon: CircleMinus, tone: "text-tertiary", "zh-CN": "已取消", en: "Cancelled" },
} satisfies Record<BackgroundTaskStatus, Status>;
const workers = {
  queued,
  running,
  failed,
  idle: { icon: Circle, tone: "text-tertiary", "zh-CN": "空闲", en: "Idle" },
  closed: { icon: CircleDashed, tone: "text-tertiary", "zh-CN": "已关闭", en: "Closed" },
} satisfies Record<TicketWorkerActivity | "failed", Status>;

export type WorkerStatus = keyof typeof workers;
export const taskStatusLabel = (status: BackgroundTaskStatus, locale: Locale) =>
  tasks[status][locale];
export const workerStatusLabel = (status: WorkerStatus, locale: Locale) => workers[status][locale];

function StatusMark({
  status,
  size = 15,
  badge,
}: {
  status: Status;
  size?: number;
  badge?: boolean;
}) {
  const { icon: Icon, tone } = status;
  const label = status[useLocale()];
  return (
    <span
      className={badge ? "ui-status ui-badge" : "ui-status"}
      style={{ color: `var(--${tone})` }}
      title={label}
    >
      <Icon
        size={size}
        aria-label={badge ? undefined : label}
        aria-hidden={badge}
        className={status === running ? "ui-spinner" : undefined}
      />
      {badge && label}
    </span>
  );
}

type TaskProps = { status: BackgroundTaskStatus; size?: number };
type WorkerProps = { status: WorkerStatus; size?: number };
export function TaskStatusIcon({ status, size }: TaskProps) {
  return <StatusMark status={tasks[status]} size={size} />;
}
export function WorkerStatusIcon({ status, size }: WorkerProps) {
  return <StatusMark status={workers[status]} size={size} />;
}
export function TaskStatusBadge({ status, size }: TaskProps) {
  return <StatusMark status={tasks[status]} size={size} badge />;
}
export function WorkerStatusBadge({ status, size }: WorkerProps) {
  return <StatusMark status={workers[status]} size={size} badge />;
}
