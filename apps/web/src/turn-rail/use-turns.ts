import type { ProjectId, RouterTurnsPage, RouterTurnsQuery } from "@eevee/protocol";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { pickLabel, useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { errorDetail } from "../lib/errors.ts";
import { messageNeighbors } from "../reading-rail/browse.ts";
import { pushToast } from "../ui/index.ts";
import { bindTurns, measureViewport, mergeWindow, type TurnIndex, type Viewport } from "./turns.ts";

type Session = { projectId: ProjectId; conversationId: number };

function fetchWindow(
  session: Session,
  query: RouterTurnsQuery,
  delay: number,
  receive: (page: RouterTurnsPage) => void,
  fail: (error: unknown) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => {
    void client.getRouterTurns(session.projectId, { ...query, limit: 41 }, signal).then(
      (page) => {
        if (!signal.aborted && page.conversationId === session.conversationId) receive(page);
      },
      (error) => {
        if (!signal.aborted) fail(error);
      },
    );
  }, delay);
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}

export function useViewport(ref: RefObject<HTMLDivElement | null>) {
  const [view, setView] = useState<Viewport>();
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    const onScroll = () => setTop(panel.scrollTop);
    const measure = () => {
      setView(measureViewport(panel));
      onScroll();
    };
    measure();
    const resize = new ResizeObserver(measure);
    const mutations = new MutationObserver(measure);
    resize.observe(panel);
    const content = panel.firstElementChild;
    if (content) {
      resize.observe(content);
      mutations.observe(content.querySelector(".ct-rows") ?? content, { childList: true });
    }
    panel.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      panel.removeEventListener("scroll", onScroll);
      mutations.disconnect();
      resize.disconnect();
    };
  }, [ref]);
  return { view, top };
}

export function useTurnIndex({
  projectId,
  conversationId,
  scrollRef,
  latestEntryId,
}: Session & { scrollRef: RefObject<HTMLDivElement | null>; latestEntryId?: number }) {
  const locale = useLocale();
  const { view, top } = useViewport(scrollRef);
  const [index, setIndex] = useState<TurnIndex>();
  const [retry, rerun] = useState(0);
  const map = useMemo(() => view && bindTurns(view, index), [view, index]);
  const scrollable = view && view.scrollHeight > view.height + 1;
  const visible = view && view.height >= 160 && view.width >= 280 && (scrollable || view.partial);
  const entryId = visible ? map?.read(top).request : undefined;
  const reset =
    visible && latestEntryId && index?.page.firstEntryId && latestEntryId < index.page.firstEntryId
      ? latestEntryId
      : undefined;
  const request = reset ?? entryId;
  useEffect(() => {
    void retry;
    if (!request) return;
    return fetchWindow(
      { projectId, conversationId },
      { entryId: request },
      55,
      (page) => setIndex((prev) => mergeWindow(prev, page, request)),
      (error) =>
        pushToast({
          title: pickLabel(locale, "未能读取对话轮次", "Couldn’t load conversation turns"),
          detail: errorDetail(error),
          tone: "error",
          action: { label: pickLabel(locale, "重试", "Retry"), run: () => rerun((n) => n + 1) },
        }),
    );
  }, [projectId, conversationId, request, locale, retry]);
  if (!visible || !map || !index || map.total < 2 || (!scrollable && map.total <= map.slots.size))
    return;
  return {
    map,
    top,
    view,
    page: index.page,
    accept: (page: RouterTurnsPage) => setIndex((prev) => mergeWindow(prev, page)),
  };
}

export function useTurnPreview(
  { projectId, conversationId }: Session,
  page: RouterTurnsPage,
  turn: number | undefined,
  ticks: readonly { turn: number }[],
  commit: boolean,
) {
  const [windows, save] = useState<RouterTurnsPage[]>([]);
  const [failure, setFailure] = useState<{ turn: number; detail: string }>();
  const first = page.firstEntryId;
  const rows = useMemo(() => {
    const pages = [page, ...windows.filter((window) => window.firstEntryId === first)];
    return new Map(
      pages
        .reverse()
        .flatMap((source) => source.rows.map((row) => [row.turn, { row, source }] as const)),
    );
  }, [page, first, windows]);
  const at = (index: number) => rows.get(index)?.row;
  const entries =
    turn === undefined
      ? []
      : messageNeighbors(turn, page.total).map((index) => ({ turn: index, row: at(index) }));
  const row = turn === undefined ? undefined : at(turn);
  const missing = ticks.find((tick) => !at(tick.turn))?.turn;
  const needsPreview =
    turn !== undefined && (!row || (!commit && entries.some((entry) => !entry.row)));
  const block =
    missing === undefined
      ? undefined
      : Math.min(page.total - 1, Math.floor(missing / 32) * 32 + 16);
  const request = needsPreview ? turn : block;
  const capacity = Math.ceil(ticks.length / 32) + 3;
  useEffect(() => {
    setFailure(undefined);
    if (request === undefined) return;
    return fetchWindow(
      { projectId, conversationId },
      { turn: request },
      commit ? 0 : 60,
      (result) => {
        if (result.firstEntryId === first && result.focus === request)
          save((previous) =>
            [result, ...previous.filter((p) => p.focus !== result.focus)].slice(0, capacity),
          );
      },
      (error) => setFailure({ turn: request, detail: errorDetail(error) }),
    );
  }, [projectId, conversationId, request, commit, first, capacity]);
  const source = turn === undefined ? undefined : rows.get(turn)?.source;
  return {
    entries,
    row,
    preview: source === page ? undefined : source,
    at,
    error: failure?.turn === turn ? failure?.detail : undefined,
  };
}
