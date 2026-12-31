import type { TreeRow } from "@eevee/protocol";
import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocale } from "../../i18n.ts";
import { entryNumber } from "../../lib/annotation-route.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { getRoute, navigate, useProjectRoute } from "../../router-store.ts";
import { Button, EmptyState } from "../../ui/index.ts";
import { Notice, PageButton, Updates } from "./Content.tsx";
import { HistoryContext } from "./Context.tsx";
import {
  destination,
  type Filters,
  hitCount,
  localDay,
  resultDays,
  rowKey,
  type Step,
  termsOf,
} from "./history.ts";
import { useLabels } from "./labels.ts";
import { MarkPanel } from "./MarkPanel.tsx";
import { ResultMessage } from "./ResultMessage.tsx";
import { useTree } from "./use-tree.ts";

type Props = {
  active: boolean;
  filters: Filters;
  entry?: number;
  slot: HTMLDivElement | null;
  input: RefObject<HTMLInputElement | null>;
};

type ReturnLink = {
  entry: number;
  to: number;
  origin: string;
  top: number;
  mode?: string;
  hint?: TreeRow;
};

type Place = { node: HTMLElement | null; key: string; top: number; offset?: number };

export function Results({ active, filters, entry, slot, input }: Props) {
  const route = useProjectRoute();
  const { projectId, panel } = route;
  const t = useLabels();
  const locale = useLocale();
  const jump = useRef(entryNumber(route.jump) ?? (filters.query ? entry : undefined)).current;
  const visible = active && !entry;
  const [step, setStep] = useState<Step>();
  const trail = useRef<ReturnLink[]>([]);
  const resume = useRef<ReturnLink | undefined>(undefined);
  const clicked = useRef<TreeRow | undefined>(undefined);
  const returning = useRef<Place | undefined>(undefined);
  const jumped = useRef(false);
  const tree = useTree(
    projectId,
    { ...filters, around: jump, limit: 40 },
    active && (visible || !!step || !!jump),
    "list",
  );
  const { page, scroll, failure, request, loadMore } = tree;
  const days = useMemo(() => resultDays(page?.rows ?? []), [page]);
  const terms = useMemo(() => termsOf(filters.query), [filters.query]);
  const results = useMemo(() => days.flatMap((day) => day.turns.flat()), [days]);
  const hint = clicked.current?.entryId === entry ? clicked.current : undefined;
  const current = hint ?? results.find((row) => row.entryId === entry);
  const index = current ? results.findIndex((row) => rowKey(row) === rowKey(current)) : -1;
  const gallery = filters.mode === "images";
  const single = !!(filters.query || filters.source || filters.marked);
  const filtered = single || gallery || !!filters.date;
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const date = new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const now = new Date();
  const today = localDay(now.getTime());
  const yesterday = localDay(now.setDate(now.getDate() - 1));
  useScrollMemory(
    `history:${projectId}:${JSON.stringify(filters)}:${jump ?? ""}`,
    scroll,
    visible && !!page,
  );
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!visible || !el || !page) return;
    const place = returning.current;
    if (place) {
      returning.current = undefined;
      const node = place.node?.isConnected
        ? place.node
        : Array.from(el.querySelectorAll<HTMLButtonElement>("[data-hs-result]")).find(
            (b) => b.dataset.hsResult === place.key,
          );
      el.scrollTop = place.top;
      if (node && place.offset !== undefined)
        el.scrollTop +=
          node.getBoundingClientRect().top - el.getBoundingClientRect().top - place.offset;
      if (panel !== "chat") node?.focus({ preventScroll: true });
    } else if (jump && !jumped.current) {
      jumped.current = true;
      const row = page.rows.find((row) => row.entryId === jump);
      const day = row && el.querySelector<HTMLElement>(`[data-hs-day="${localDay(row.at)}"]`);
      if (day) el.scrollTop += day.getBoundingClientRect().top - el.getBoundingClientRect().top;
    }
  }, [visible, scroll, page, panel, jump]);
  function open(row?: TreeRow, linkId?: number) {
    trail.current = [];
    resume.current = undefined;
    const container = scroll.current;
    const focused = document.activeElement;
    const node = focused instanceof HTMLElement && container?.contains(focused) ? focused : null;
    returning.current = {
      node,
      key: row ? rowKey(row) : "",
      top: container?.scrollTop ?? 0,
      offset:
        container && node && container.contains(node)
          ? node.getBoundingClientRect().top - container.getBoundingClientRect().top
          : undefined,
    };
    clicked.current = row;
    navigate({
      ...route,
      panel: undefined,
      mode: filters.mode,
      entry: String(row?.entryId ?? linkId),
    });
  }
  function follow(to: number) {
    if (!entry) return;
    const origin = document.activeElement?.closest<HTMLElement>("[data-mark-entry]");
    const top = origin?.closest(".hs-scroll")?.scrollTop ?? 0;
    trail.current.push({
      entry,
      to,
      top,
      origin: origin?.dataset.markEntry ?? "",
      mode: route.mode,
      hint: current,
    });
    resume.current = undefined;
    navigate({ ...route, entry: String(to) });
  }
  function back(search = false) {
    setStep(undefined);
    const link = trail.current.pop();
    if (!search && link && link.to === entry) {
      resume.current = link;
      clicked.current = link.hint;
      navigate({ ...route, mode: link.mode, entry: String(link.entry) }, { replace: true });
      return;
    }
    trail.current = [];
    resume.current = undefined;
    navigate({ ...route, entry: undefined }, { replace: true });
    if (!search) return;
    const target = getRoute();
    requestAnimationFrame(() => {
      if (getRoute() === target) {
        input.current?.focus({ preventScroll: true });
        input.current?.select();
      }
    });
  }
  useLayoutEffect(() => {
    if (!step || !active || request) return;
    if (failure && entry) return;
    if (entry && page && current) {
      const next = destination(page, current, step);
      if (typeof next === "string") {
        loadMore(next);
        return;
      }
      if (next) {
        clicked.current = next;
        navigate({ ...route, entry: String(next.entryId) }, { replace: true });
      }
    }
    setStep(undefined);
  }, [step, entry, active, request, page, current, failure, loadMore, route]);
  const navigation =
    page && current && index >= 0
      ? {
          count: `${index + 1} / ${hitCount(page)}`,
          previous: !!destination(page, current, -1),
          next: !!destination(page, current, 1),
          move: (direction: Step) => {
            if (failure) tree.retry();
            setStep(direction);
          },
          busy: !!step && !failure,
          error: step ? failure?.error : undefined,
          retry: tree.retry,
        }
      : undefined;
  return (
    <>
      <MarkPanel active={visible} follow={(id) => open(undefined, id)}>
        <div className="hs-scroll hs-list" tabIndex={-1} hidden={!!entry} ref={scroll}>
          <div className="hs-sheet hs-results">
            <Notice window={tree} />
            {page && !results.length && !request && !failure && (
              <EmptyState
                title={filtered ? t.noMatches : t.empty}
                action={
                  filtered && (
                    <Button onClick={() => navigate({ projectId, view: "history" })}>
                      <span>{t.reset}</span>
                    </Button>
                  )
                }
              />
            )}
            <PageButton window={tree} direction="newer" label={t.newer} />
            {page &&
              days.map(({ day, turns }) => {
                const stamp = new Date(`${day}T12:00`);
                return (
                  <section className="hs-day" key={day} data-hs-day={day}>
                    <h2>
                      <span>
                        {day === today
                          ? t.today
                          : day === yesterday
                            ? t.yesterday
                            : weekday.format(stamp)}
                      </span>
                      <time dateTime={day}>{date.format(stamp)}</time>
                    </h2>
                    <div className={gallery ? "hs-gallery" : "hs-turns"}>
                      {turns.map(
                        (turn) =>
                          turn[0] && (
                            <div className="hs-turn" key={turn[0]?.turnEntryId ?? rowKey(turn[0])}>
                              {turn.map((row) => (
                                <ResultMessage
                                  key={rowKey(row)}
                                  row={row}
                                  conversationId={page.conversationId}
                                  terms={terms}
                                  single={single}
                                  promptVisible={turn[0]?.source === "user"}
                                  gallery={gallery}
                                  time={time}
                                  onLocate={() => open(row)}
                                />
                              ))}
                            </div>
                          ),
                      )}
                    </div>
                  </section>
                );
              })}
            <PageButton window={tree} direction="older" label={t.more} />
          </div>
        </div>
      </MarkPanel>
      {slot &&
        page &&
        createPortal(
          <>
            {!!terms.length && (
              <span className="hs-count" aria-live="polite">
                <span className="hs-count-label">{t.hits(hitCount(page))}</span>
                <span className="hs-count-number" aria-hidden="true">
                  {hitCount(page)}
                </span>
              </span>
            )}
            {!request && !failure && (
              <Updates
                projectId={projectId}
                active={visible}
                refresh={() => {
                  if (jump) navigate({ ...route, jump: undefined });
                  else tree.refresh();
                  scroll.current?.scrollTo(0, 0);
                }}
              />
            )}
          </>,
          slot,
        )}
      {entry && (
        <MarkPanel
          key={`${entry}:${route.mode}:${current?.toolCallId ?? ""}`}
          follow={follow}
          active={active}
        >
          <HistoryContext
            resume={resume.current?.entry === entry ? resume.current : undefined}
            active={active}
            entryId={entry}
            hint={current}
            back={back}
            navigation={trail.current.at(-1)?.to === entry ? undefined : navigation}
          />
        </MarkPanel>
      )}
    </>
  );
}
