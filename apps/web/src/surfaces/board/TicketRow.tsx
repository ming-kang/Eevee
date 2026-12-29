import { isClosedTicket, type RouterQuestion, TicketId, type TicketSummary } from "@eevee/protocol";
import {
  ArrowDown,
  ArrowUp,
  CircleCheck,
  Ellipsis,
  Pin,
  PinOff,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { type Locale, useLocale } from "../../i18n.ts";
import { formatHash } from "../../route.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { MenuButton, type MenuItem } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import type { RequestAction } from "./use-ticket-actions.tsx";

export type OrderActions = {
  pinned: boolean;
  previous?: TicketId;
  next?: TicketId;
  move: (from: TicketId, to: TicketId) => void;
  togglePin: () => void;
  drag: (id?: TicketId) => void;
  dragged?: TicketId;
  drop?: "before" | "after";
  reset?: () => void;
};

function timestamp(time: Date, locale: Locale) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (time.toDateString() === today.toDateString())
    return time.toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  if (time.toDateString() === yesterday.toDateString()) return labels[locale].yesterday;
  return time.toLocaleDateString(locale, {
    year: today.getFullYear() !== time.getFullYear() ? "numeric" : undefined,
    month: "short",
    day: "numeric",
  });
}

function orderMenu(order: OrderActions, id: TicketId, text: (typeof labels)[Locale]): MenuItem[] {
  const { pinned, previous, next, reset } = order;
  const items: MenuItem[] = [
    {
      label: pinned ? text.unpin : text.pin,
      icon: pinned ? <PinOff size={15} /> : <Pin size={15} />,
      onSelect: order.togglePin,
    },
  ];
  if (previous || next)
    items.push(
      {
        label: text.moveUp,
        icon: <ArrowUp size={15} />,
        disabled: !previous,
        onSelect: () => previous && order.move(id, previous),
      },
      {
        label: text.moveDown,
        icon: <ArrowDown size={15} />,
        disabled: !next,
        onSelect: () => next && order.move(id, next),
      },
    );
  if (reset) items.push({ label: text.reset, icon: <RotateCcw size={15} />, onSelect: reset });
  return [...items, "separator"];
}

export function TicketRow({
  ticket,
  question,
  requestAction,
  order,
}: {
  ticket: TicketSummary;
  question?: RouterQuestion;
  requestAction: RequestAction;
  order?: OrderActions;
}) {
  const route = useProjectRoute();
  const locale = useLocale();
  const text = labels[locale];
  const [over, setOver] = useState(false);
  const id = ticket.id;
  const target = { projectId: route.projectId, view: "ticket", ticketId: id } as const;
  const count = ticket.runningWorkerCount ?? 0;
  const closed = isClosedTicket(ticket);
  const time = new Date(ticket.closedAt ?? ticket.updatedAt);
  const movable = !!(order?.next || order?.previous);
  const items: MenuItem[] = closed
    ? [
        {
          label: text.action.open,
          icon: <RotateCcw size={15} />,
          onSelect: () => requestAction(id, "open"),
        },
        "separator",
        {
          label: text.action.delete,
          icon: <Trash2 size={15} />,
          danger: true,
          onSelect: () => requestAction(id, "delete"),
        },
      ]
    : [
        ...(order ? orderMenu(order, id, text) : []),
        {
          label: text.action.close,
          icon: <CircleCheck size={15} />,
          onSelect: () => requestAction(id, "close"),
        },
      ];
  const number = `#${TicketId.number(id)}`;
  const details = [
    order?.pinned && text.pinned,
    count > 0 && text.workerCount(count),
    time.toLocaleString(locale),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li
      className="bd-row"
      data-ticket={id}
      data-drop={over ? order?.drop : undefined}
      data-dragging={order?.dragged === id || undefined}
      onDragOver={(event) => {
        if (!order?.drop) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (
          !(
            event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
          )
        )
          setOver(false);
      }}
      onDrop={(event) => {
        if (!order?.drop || !order.dragged) return;
        event.preventDefault();
        setOver(false);
        order.move(order.dragged, id);
        order.drag();
      }}
    >
      <a
        className="bd-link"
        href={formatHash(target)}
        title={movable ? `${ticket.title}\n${text.drag}` : ticket.title}
        aria-label={`${number} ${ticket.title}`}
        aria-description={details}
        aria-keyshortcuts={movable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
        draggable={movable}
        onDragStart={(event) => {
          if (!movable) return;
          event.dataTransfer.setData("text/plain", id);
          event.dataTransfer.effectAllowed = "move";
          order?.drag(id);
        }}
        onDragEnd={() => order?.drag()}
        onKeyDown={(event) => {
          if (!order || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
          const to =
            event.key === "ArrowUp"
              ? order.previous
              : event.key === "ArrowDown"
                ? order.next
                : undefined;
          if (to) {
            event.preventDefault();
            order.move(id, to);
          }
        }}
        onClick={(event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          navigate(target);
        }}
      >
        <span className="bd-id">{number}</span>
        <span className="bd-truncate">{ticket.title}</span>
        {order?.pinned && <Pin size={13} aria-hidden="true" />}
        <time dateTime={time.toISOString()} title={time.toLocaleString(locale)}>
          {timestamp(time, locale)}
        </time>
        {!closed && !question && (
          <span className="bd-state" title={count > 0 ? text.workerCount(count) : undefined}>
            {count > 0 && text.running}
          </span>
        )}
      </a>
      {!closed && question && (
        <div className="bd-state">
          <button
            className="bd-question"
            type="button"
            aria-haspopup="dialog"
            aria-label={text.answer(question.items[0]?.question ?? question.id)}
            title={question.items[0]?.question}
            onClick={() => navigate({ ...route, questionId: question.id })}
          >
            {text.pending}
          </button>
        </div>
      )}
      <MenuButton className="bd-menu" label={text.actions(ticket.title)} items={items}>
        <Ellipsis size={16} aria-hidden="true" />
      </MenuButton>
    </li>
  );
}
