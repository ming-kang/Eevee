import type { TicketSummary, TicketWorkerProgress } from "@eevee/protocol";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  Clock,
  LoaderCircle,
  type LucideIcon,
  MessageCircleQuestionMark,
} from "lucide-react";
import { ticketStatusLabel } from "./board.ts";
import { useI18n } from "./i18n.tsx";

const statusIcons = {
  draft: CircleDashed,
  running: LoaderCircle,
  stopping: LoaderCircle,
  review: CircleDot,
  blocked: CircleAlert,
  stopped: CircleSlash,
  failed: CircleX,
  done: CircleCheck,
} satisfies Record<TicketSummary["status"], LucideIcon>;

type TicketStatusProps = {
  status: TicketSummary["status"];
  waitingForUser?: boolean;
  phase?: TicketWorkerProgress["phase"];
};

export function TicketStatus({ status, waitingForUser, phase }: TicketStatusProps) {
  const { t } = useI18n();
  return (
    <span className="ticket-status" data-status={waitingForUser ? "question" : status}>
      {t(waitingForUser ? "Waiting for you" : ticketStatusLabel({ status, phase }))}
    </span>
  );
}

export function TicketStateIcon({
  status,
  waitingForUser,
  phase,
  spoken,
}: TicketStatusProps & { spoken?: boolean }) {
  const { t } = useI18n();
  const StatusIcon = waitingForUser
    ? MessageCircleQuestionMark
    : phase
      ? Clock
      : statusIcons[status];
  const label = t(waitingForUser ? "Waiting for you" : ticketStatusLabel({ status, phase }));
  return (
    <span
      className="ticket-toggle"
      data-status={waitingForUser ? "question" : status}
      data-idle={(!waitingForUser && phase !== undefined) || undefined}
      title={label}
    >
      <StatusIcon className="ticket-state" aria-hidden="true" />
      {spoken && <span className="sr-only">{label}</span>}
    </span>
  );
}
