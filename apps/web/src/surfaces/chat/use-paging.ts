import {
  type RefObject,
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { useAgent } from "../../store/agent-store.ts";
import { canPrefetch } from "../../store/transcript-window.ts";

type Agent = ReturnType<typeof useAgent>;

function adjacentBoundary(items: Agent["items"], direction: number, frontier?: number) {
  const gap =
    direction > 0
      ? items.find((item) => item.kind === "gap" && item.after >= (frontier ?? 0))
      : items.findLast((item) => item.kind === "gap" && item.upTo <= (frontier ?? Infinity));
  if (gap?.kind === "gap") return `gap:${gap.after}:${gap.upTo}`;
  return direction > 0 ? undefined : "earlier";
}

export function usePaging(
  ref: RefObject<HTMLDivElement | null>,
  agent: Agent,
  paused: boolean,
  seed: boolean,
  readAnchor: () => { entryId: number; located?: boolean } | undefined,
  onCompactScroll: () => void,
) {
  const [failures, setFailures] = useState(() => new Map<string, unknown>());
  const [loading, setLoading] = useState<string>();
  const controller = useRef<AbortController>(undefined);
  const budget = useRef(3);
  const seeking = useRef(false);
  const direction = useRef(0);
  const frontier = useRef<number>(undefined);
  const last = useRef<string>(undefined);
  const held = useRef(false);
  const moved = useCallback(() => {
    if (!held.current) budget.current = 3;
  }, []);
  const stop = useCallback(() => {
    controller.current?.abort();
    held.current = false;
    budget.current = 3;
    direction.current = 0;
    frontier.current = undefined;
    last.current = undefined;
  }, []);
  const hold = useCallback(() => {
    stop();
    held.current = true;
    budget.current = 0;
  }, [stop]);
  const load = useCallback(
    async (row: HTMLElement, seek = false) => {
      const node = ref.current;
      const key = row.dataset.key;
      if (!node || !key || controller.current || agent.loadingOlder) return;
      const gap = agent.items.find(
        (item) => item.kind === "gap" && `gap:${item.after}:${item.upTo}` === key,
      );
      const short = node.scrollHeight <= node.clientHeight + 1;
      const compact = short && !readAnchor()?.located;
      const directed = compact || direction.current !== 0;
      const reverse = directed
        ? direction.current <= 0
        : row.offsetTop + row.offsetHeight / 2 < node.scrollTop + node.clientHeight * 0.3;
      const edge = gap?.kind === "gap" ? (reverse ? gap.upTo : gap.after) : agent.entries[0]?.id;
      const outside =
        row.offsetTop + row.offsetHeight < node.scrollTop ||
        row.offsetTop > node.scrollTop + node.clientHeight;
      if (
        (outside || (gap?.kind === "gap" && !short)) &&
        !canPrefetch(agent.entries, readAnchor()?.entryId, edge)
      )
        return;
      const token = `${seek ? "dialogue" : reverse ? "before" : "after"}:${edge}`;
      if (last.current === token && !failures.has(key)) return;
      last.current = token;
      const pivot = directed && !readAnchor()?.located ? edge : undefined;
      frontier.current = compact ? edge : undefined;
      if (frontier.current) {
        const tail = agent.entries.at(-1)?.id;
        const span =
          tail && node.parentElement?.dataset.agent === "router"
            ? [frontier.current, tail]
            : undefined;
        agent.setAnchor(frontier.current, span);
      }
      const request = new AbortController();
      controller.current = request;
      budget.current--;
      seeking.current = seek;
      setLoading(key);
      if (failures.has(key))
        setFailures((old) => {
          const next = new Map(old);
          next.delete(key);
          return next;
        });
      const result = await (seek && edge
        ? agent.loadDialogue(edge, request.signal)
        : gap?.kind === "gap"
          ? agent.fillGap(gap, reverse, request.signal, pivot)
          : agent.loadOlder(request.signal, pivot));
      if (request.signal.aborted) last.current = undefined;
      if (!request.signal.aborted && result?.error !== undefined) {
        const next = new Map(
          [...failures].filter(([k]) => node.querySelector(`.ct-row[data-key="${CSS.escape(k)}"]`)),
        );
        next.set(key, result.error);
        setFailures(next);
      }
      controller.current = undefined;
      seeking.current = false;
      setLoading(undefined);
    },
    [agent, ref, failures, readAnchor],
  );

  const check = useEffectEvent(() => {
    const node = ref.current;
    if (
      !node?.clientHeight ||
      paused ||
      controller.current ||
      agent.loadingOlder ||
      agent.error ||
      held.current
    )
      return;
    const height = node.clientHeight;
    const line = node.scrollTop + height * 0.3;
    const anchor = readAnchor();
    if (anchor?.located && direction.current === 0) return;
    const short = node.scrollHeight <= height + 1;
    const seek =
      budget.current === 0 &&
      short &&
      !!node.dataset.tail &&
      direction.current === 0 &&
      !node.querySelector("[data-user-entry]");
    if (budget.current <= 0 && !seek) return;
    if ((short || direction.current !== 0) && !anchor?.located) {
      const edge = short
        ? frontier.current
        : node.scrollTop <= 1 && direction.current < 0
          ? agent.entries[0]?.id
          : anchor?.entryId;
      const key = adjacentBoundary(agent.items, direction.current, edge);
      const row =
        key &&
        !failures.has(key) &&
        node.querySelector<HTMLElement>(`.ct-row[data-key="${CSS.escape(key)}"]`);
      if (
        row &&
        row.offsetTop + row.offsetHeight >= node.scrollTop - height * 0.75 &&
        row.offsetTop <= node.scrollTop + height * 1.75
      )
        void load(row, seek);
      return;
    }
    let nearest: HTMLElement | undefined;
    let distance = Infinity;
    for (const row of node.querySelectorAll<HTMLElement>(
      ".ct-row[data-kind=earlier],.ct-row[data-kind=gap]",
    )) {
      if (!row.dataset.key || failures.has(row.dataset.key)) continue;
      if (row.dataset.kind === "earlier" && seed && budget.current > 1) return void load(row);
      const y = row.offsetTop;
      if (
        y + row.offsetHeight < node.scrollTop - height * 0.75 ||
        y > node.scrollTop + height * 1.75
      )
        continue;
      if (Math.abs(y - line) < distance) {
        nearest = row;
        distance = Math.abs(y - line);
      }
    }
    if (nearest) void load(nearest);
  });
  const scrollCompact = useEffectEvent(onCompactScroll);
  const items = agent.items;
  const ready = !agent.loadingOlder && !paused && !loading;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !items.length) return;
    let frame = 0;
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    }
    function interact(event: WheelEvent | KeyboardEvent | TouchEvent) {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      )
        return;
      if (
        event.target instanceof Element &&
        (event.target.closest("textarea,input,select,[contenteditable]") ||
          (!(event instanceof WheelEvent) && event.target.closest("[data-group-body]")))
      )
        return;
      let intent = 0;
      if (event instanceof KeyboardEvent) {
        if (event.target !== node) return;
        if (event.key === "ArrowUp" || event.key === "PageUp") intent = -1;
        else if (event.key === "ArrowDown" || event.key === "PageDown") intent = 1;
        else return;
      } else if (event instanceof WheelEvent) {
        if (event.buttons || !event.deltaY) return;
        intent = Math.sign(event.deltaY);
      }
      if (seeking.current || intent * direction.current < 0) {
        controller.current?.abort();
        last.current = undefined;
      }
      if (
        node &&
        intent &&
        (node.scrollHeight <= node.clientHeight + 1 || (intent < 0 && node.scrollTop <= 1))
      )
        scrollCompact();
      direction.current = intent;
      held.current = false;
      budget.current = 3;
      schedule();
    }
    const events = new AbortController();
    for (const type of ["wheel", "keydown", "touchmove"] as const)
      node.addEventListener(type, interact, { passive: true, signal: events.signal });
    node.addEventListener("scroll", schedule, { passive: true, signal: events.signal });
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    if (ready) schedule();
    return () => {
      events.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [ref, ready, items]);
  useLayoutEffect(() => stop, [stop]);
  return {
    failures,
    loading,
    stop,
    hold,
    moved,
    frontier,
    retry: (key: string) => {
      const row = ref.current?.querySelector<HTMLElement>(`.ct-row[data-key="${CSS.escape(key)}"]`);
      if (row) {
        budget.current = 3;
        void load(row, last.current?.startsWith("dialogue:"));
      }
    },
  };
}
