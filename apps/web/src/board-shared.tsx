import type { TicketSummary } from "@eevee/protocol";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  LoaderCircle,
  type LucideIcon,
  MessageCircleQuestionMark,
} from "lucide-react";
import { TICKET_STATUS_LABELS } from "./board.ts";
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
};

export function TicketStatus({ status, waitingForUser }: TicketStatusProps) {
  const { t } = useI18n();
  return (
    <span className="ticket-status" data-status={waitingForUser ? "question" : status}>
      {t(waitingForUser ? "Waiting for you" : TICKET_STATUS_LABELS[status])}
    </span>
  );
}

export function TicketStateIcon({ status, waitingForUser }: TicketStatusProps) {
  const { t } = useI18n();
  const StatusIcon = waitingForUser ? MessageCircleQuestionMark : statusIcons[status];
  return (
    <span
      className="ticket-toggle"
      data-status={waitingForUser ? "question" : status}
      title={t(waitingForUser ? "Waiting for you" : TICKET_STATUS_LABELS[status])}
    >
      <StatusIcon className="ticket-state" aria-hidden="true" />
    </span>
  );
}
