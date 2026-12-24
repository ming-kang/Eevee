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
import { TICKET_STATE_LABELS, type TicketState } from "./board.ts";
import { useI18n } from "./i18n.tsx";

const stateIcons = {
  question: MessageCircleQuestionMark,
  open: CircleDashed,
  queued: Clock,
  waiting: Clock,
  running: LoaderCircle,
  stopping: LoaderCircle,
  replied: CircleDot,
  failed: CircleX,
  reported: CircleDot,
  blocked: CircleAlert,
  stopped: CircleSlash,
  done: CircleCheck,
} satisfies Record<TicketState, LucideIcon>;

export function TicketStatus({ state }: { state: TicketState }) {
  const { t } = useI18n();
  return (
    <span className="ticket-status" data-status={state}>
      {t(TICKET_STATE_LABELS[state])}
    </span>
  );
}

export function TicketStateIcon({ state, spoken }: { state: TicketState; spoken?: boolean }) {
  const { t } = useI18n();
  const StateIcon = stateIcons[state];
  const label = t(TICKET_STATE_LABELS[state]);
  return (
    <span className="ticket-toggle" data-status={state} title={label}>
      <StateIcon className="ticket-state" aria-hidden="true" />
      {spoken && <span className="sr-only">{label}</span>}
    </span>
  );
}
