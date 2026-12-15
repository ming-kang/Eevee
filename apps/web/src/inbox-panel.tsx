import type { InboxItem, TicketSummary } from "@eevee/protocol";
import { ChevronRight, Inbox as InboxIcon, X } from "lucide-react";
import {
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import { groupInboxItems, inboxSubject, inboxTicket } from "./inbox-index.ts";
import { relativeTime } from "./project-events-core.ts";
import { Empty, ErrorLine } from "./ui.tsx";

const PANEL_WIDTH = 380;
const VIEWPORT_GUTTER = 8;

function visibleElement(element: HTMLElement | null): element is HTMLElement {
  if (!element?.isConnected || element.closest("[inert], [aria-hidden='true']")) return false;
  const style = getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  return (
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    style.visibility !== "collapse" &&
    rect.width > 0 &&
    rect.height > 0
  );
}

function placePanel(panel: HTMLDialogElement, anchor: HTMLElement | null) {
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
  const width = Math.max(0, Math.min(PANEL_WIDTH, viewportWidth - VIEWPORT_GUTTER * 2));
  const availableHeight = Math.max(0, viewportHeight - VIEWPORT_GUTTER * 2);
  panel.style.width = `${width}px`;
  panel.style.maxHeight = `${availableHeight}px`;

  const button = visibleElement(anchor) ? anchor : null;
  const anchorRect = button?.getBoundingClientRect();
  const anchorOnscreen =
    anchorRect &&
    anchorRect.right > 0 &&
    anchorRect.bottom > 0 &&
    anchorRect.left < viewportWidth &&
    anchorRect.top < viewportHeight
      ? anchorRect
      : undefined;
  const height = Math.min(panel.offsetHeight, availableHeight);
  const desiredLeft = anchorOnscreen ? anchorOnscreen.right + 8 : 16;
  const desiredTop = anchorOnscreen ? anchorOnscreen.top - 4 : 56;
  const maximumLeft = Math.max(VIEWPORT_GUTTER, viewportWidth - width - VIEWPORT_GUTTER);
  const maximumTop = Math.max(VIEWPORT_GUTTER, viewportHeight - height - VIEWPORT_GUTTER);
  const left = Math.max(VIEWPORT_GUTTER, Math.min(desiredLeft, maximumLeft));
  const top = Math.max(VIEWPORT_GUTTER, Math.min(desiredTop, maximumTop));
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
  panel.style.maxHeight = `${Math.max(0, viewportHeight - top - VIEWPORT_GUTTER)}px`;
}

function InboxEntry({
  item,
  tickets,
  now,
  select,
}: {
  item: InboxItem;
  tickets: readonly TicketSummary[];
  now: number;
  select: (item: InboxItem) => void;
}) {
  const { locale, t } = useI18n();
  const { payload } = item;
  const kind =
    payload.kind === "question"
      ? payload.items.length === 1
        ? t("Question")
        : t("{count} questions", { count: payload.items.length })
      : payload.kind === "review"
        ? t("Review requested")
        : t("Failure report");
  const subject = inboxSubject(item);
  const source = inboxTicket(item, tickets)?.title ?? t("Router");
  const updated = new Date(item.updatedAt);
  return (
    <button
      type="button"
      className="inbox-index-item"
      data-inbox-entry
      data-kind={item.kind}
      data-status={item.status}
      onClick={() => select(item)}
    >
      <span className="inbox-index-item-head">
        <span className="inbox-index-kind" data-kind={item.kind}>
          {kind}
        </span>
        <time dateTime={updated.toISOString()} title={updated.toLocaleString(locale)}>
          {relativeTime(item.updatedAt, now, locale)}
        </time>
      </span>
      <span className="inbox-index-subject" dir="auto" title={subject}>
        {subject}
      </span>
      <span className="inbox-index-meta">
        <span className="inbox-index-source" dir="auto" title={source}>
          {source}
        </span>
        {item.status !== "pending" && (
          <span className="inbox-index-status">
            {t(item.status === "answered" ? "Answered" : "Dismissed")}
          </span>
        )}
      </span>
    </button>
  );
}

function InboxEntries({
  items,
  tickets,
  now,
  select,
}: {
  items: readonly InboxItem[];
  tickets: readonly TicketSummary[];
  now: number;
  select: (item: InboxItem) => void;
}) {
  return (
    <ul className="inbox-index-list">
      {items.map((item) => (
        <li key={item.id}>
          <InboxEntry item={item} tickets={tickets} now={now} select={select} />
        </li>
      ))}
    </ul>
  );
}

function InboxGroup({
  id,
  label,
  items,
  tickets,
  now,
  select,
}: {
  id: string;
  label: string;
  items: readonly InboxItem[];
  tickets: readonly TicketSummary[];
  now: number;
  select: (item: InboxItem) => void;
}) {
  return (
    <section className="inbox-index-group" aria-labelledby={id}>
      <h3 id={id}>
        {label} <span className="inbox-index-count">{items.length}</span>
      </h3>
      <InboxEntries items={items} tickets={tickets} now={now} select={select} />
    </section>
  );
}

export function InboxPanel({
  items,
  tickets,
  anchor,
  close,
  select,
  connectionError,
}: {
  items: readonly InboxItem[];
  tickets: readonly TicketSummary[];
  anchor: RefObject<HTMLButtonElement | null>;
  close: () => void;
  select: (item: InboxItem) => void;
  connectionError?: string;
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [now, setNow] = useState(() => Date.now());
  const groups = useMemo(() => groupInboxItems(items), [items]);
  const resolvedLabel = t("Resolved ({count})", { count: groups.resolved.length });
  useEscapeLayer(true, close);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!element.open) element.showModal();
    placePanel(element, anchor.current);
    const firstEntry = Array.from(element.querySelectorAll<HTMLElement>("[data-inbox-entry]")).find(
      (entry) => entry.getClientRects().length > 0,
    );
    const focusTarget =
      firstEntry ?? element.querySelector<HTMLElement>("[data-inbox-close]") ?? element;
    focusTarget.focus({ preventScroll: true });

    let frame: number | undefined;
    const schedulePlace = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        placePanel(element, anchor.current);
      });
    };
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedulePlace);
    observer?.observe(element);
    if (anchor.current) observer?.observe(anchor.current);
    window.addEventListener("resize", schedulePlace, { passive: true });
    window.addEventListener("scroll", schedulePlace, { capture: true, passive: true });
    window.visualViewport?.addEventListener("resize", schedulePlace, { passive: true });
    window.visualViewport?.addEventListener("scroll", schedulePlace, { passive: true });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", schedulePlace);
      window.removeEventListener("scroll", schedulePlace, true);
      window.visualViewport?.removeEventListener("resize", schedulePlace);
      window.visualViewport?.removeEventListener("scroll", schedulePlace);
      element.close();
      const returnFocus = visibleElement(anchor.current) ? anchor.current : previousFocus;
      if (visibleElement(returnFocus)) returnFocus.focus({ preventScroll: true });
    };
  }, [anchor]);

  return (
    <dialog
      ref={panel}
      className="inbox-panel"
      closedby="any"
      aria-labelledby={`${id}-title`}
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClose={close}
      onKeyDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        ) {
          event.preventDefault();
          close();
        }
      }}
    >
      <header className="inbox-index-header">
        <h2 id={`${id}-title`}>
          <InboxIcon aria-hidden="true" /> {t("Inbox")}
        </h2>
        <button
          type="button"
          className="icon inbox-index-close"
          data-inbox-close
          aria-label={t("Close")}
          title={t("Close")}
          onClick={close}
        >
          <X aria-hidden="true" />
        </button>
      </header>
      <ErrorLine message={connectionError} />
      <div className="inbox-index-scroll scroll">
        {groups.waiting.length + groups.attention.length === 0 && (
          <Empty>{t("Inbox is clear.")}</Empty>
        )}
        {groups.waiting.length > 0 && (
          <InboxGroup
            id={`${id}-waiting`}
            label={t("Waiting for you")}
            items={groups.waiting}
            tickets={tickets}
            now={now}
            select={select}
          />
        )}
        {groups.attention.length > 0 && (
          <InboxGroup
            id={`${id}-attention`}
            label={t("Needs attention")}
            items={groups.attention}
            tickets={tickets}
            now={now}
            select={select}
          />
        )}
        {groups.resolved.length > 0 && (
          <details className="inbox-index-resolved">
            <summary>
              <ChevronRight aria-hidden="true" />
              <span>{resolvedLabel}</span>
            </summary>
            <InboxEntries items={groups.resolved} tickets={tickets} now={now} select={select} />
          </details>
        )}
      </div>
    </dialog>
  );
}
