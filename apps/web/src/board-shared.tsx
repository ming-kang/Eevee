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

export function TicketStatus({ status }: { status: TicketSummary["status"] }) {
  const { t } = useI18n();
  return (
    <span className="ticket-status" data-status={status}>
      {t(TICKET_STATUS_LABELS[status])}
    </span>
  );
}

export function TicketStateIcon({ status }: { status: TicketSummary["status"] }) {
  const { t } = useI18n();
  const StatusIcon = statusIcons[status];
  return (
    <span className="ticket-toggle" data-status={status} title={t(TICKET_STATUS_LABELS[status])}>
      <StatusIcon className="ticket-state" aria-hidden="true" />
    </span>
  );
}
