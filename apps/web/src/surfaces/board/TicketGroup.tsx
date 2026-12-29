import type { RouterQuestion, TicketId } from "@eevee/protocol";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { getRoute, useProjectRoute } from "../../router-store.ts";
import { Button, ErrorBanner, IconButton, pushToast } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { moveTicket, type Placement, pageSizes, placeTickets, togglePin } from "./placement.ts";
import { type OrderActions, TicketRow } from "./TicketRow.tsx";
import type { RequestAction } from "./use-ticket-actions.tsx";
import { type PageProps, useTicketPages } from "./use-ticket-pages.ts";

type GroupProps = PageProps & {
  byTicket: ReadonlyMap<TicketId, RouterQuestion[]>;
  requestAction: RequestAction;
};

function useOrder(
  { tickets, closed, searching, preferences, changePreferences }: GroupProps,
  go: (page: number) => void,
) {
  const route = useProjectRoute();
  const text = labels[useLocale()];
  const [dragged, drag] = useState<TicketId>();
  const zones = useMemo(() => {
    const pins = new Set(preferences.pinned);
    const pinned: TicketId[] = [];
    const normal: TicketId[] = [];
    for (const { id } of tickets) (pins.has(id) ? pinned : normal).push(id);
    return { pins, pinned, normal };
  }, [preferences.pinned, tickets]);

  function apply(placement: Placement, focus?: TicketId) {
    const size = preferences.size;
    changePreferences({ ...placement, size });
    if (!focus) return;
    const index = placeTickets(tickets, placement).findIndex((item) => item.id === focus);
    if (index === -1) return;
    go(Math.floor(index / size) + 1);
    requestAnimationFrame(() => {
      if (getRoute() !== route) return;
      document.querySelector<HTMLElement>(`.bd-row[data-ticket="${focus}"] .bd-link`)?.focus();
    });
  }
  function reset() {
    apply({ pinned: [], order: [] });
    pushToast({
      title: text.resetDone,
      action: {
        label: text.undo,
        run: () => {
          if (getRoute() === route) apply(preferences);
        },
      },
    });
  }

  return function order(id: TicketId): OrderActions | undefined {
    if (closed || searching) return;
    const pinned = zones.pins.has(id);
    const zone = pinned ? zones.pinned : zones.normal;
    const index = zone.indexOf(id);
    const from = dragged ? zone.indexOf(dragged) : -1;
    return {
      pinned,
      previous: zone[index - 1],
      next: zone[index + 1],
      togglePin: () => apply(togglePin(preferences, id), id),
      move: (from, to) => apply(moveTicket(preferences, tickets, from, to), from),
      drag,
      dragged,
      drop: from < 0 || from === index ? undefined : from < index ? "after" : "before",
      reset: preferences.order.length || preferences.pinned.length ? reset : undefined,
    };
  };
}

export function TicketGroup(props: GroupProps) {
  const { closed, total, byTicket, requestAction, searching } = props;
  const text = labels[useLocale()];
  const title = closed ? text.closedGroup : text.openGroup;
  const section = useRef<HTMLElement>(null);
  const { page, pages, start, size, visible, incomplete, go, resize, loading, failure } =
    useTicketPages(props);
  const order = useOrder(props, go);
  const previousPage = useRef(page);
  useLayoutEffect(() => {
    if (previousPage.current === page) return;
    previousPage.current = page;
    const scroller = section.current?.closest(".bd-scroll");
    if (scroller) scroller.scrollTop = 0;
  }, [page]);
  return (
    <section
      ref={section}
      className="bd-group"
      data-group={closed ? "closed" : "open"}
      aria-label={title}
    >
      {total === 0 ? (
        <p className="bd-empty">
          {searching ? text.noResults : closed ? text.emptyClosed : text.emptyOpen}
        </p>
      ) : (
        <ul className="bd-list">
          {visible.map((ticket) => (
            <TicketRow
              key={ticket.id}
              ticket={ticket}
              question={byTicket.get(ticket.id)?.[0]}
              requestAction={requestAction}
              order={order(ticket.id)}
            />
          ))}
        </ul>
      )}
      {failure ? (
        <ErrorBanner error={failure.error} onRetry={() => void go(failure.page)} />
      ) : (
        incomplete && (
          <div className="bd-older">
            <Button loading={loading} onClick={() => void go(page)}>
              <span>{text.older}</span>
            </Button>
          </div>
        )
      )}
      {total > 10 && (
        <footer className="bd-pager">
          <label className="bd-size">
            <span>{text.perPage}</span>
            <select
              aria-label={text.perPage}
              value={size}
              disabled={loading}
              onChange={(event) => resize(Number(event.target.value))}
            >
              {pageSizes.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <span className="bd-range">
            {start + 1}–{start + visible.length} / {total}
          </span>
          {pages > 1 && (
            <>
              <IconButton
                aria-label={text.previous}
                disabled={loading || page === 1}
                onClick={() => void go(page - 1)}
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </IconButton>
              <span aria-live="polite">
                {page} / {pages}
              </span>
              <IconButton
                aria-label={text.next}
                disabled={incomplete || page === pages}
                loading={loading && !incomplete}
                onClick={() => void go(page + 1)}
              >
                <ChevronRight size={16} aria-hidden="true" />
              </IconButton>
            </>
          )}
        </footer>
      )}
    </section>
  );
}
