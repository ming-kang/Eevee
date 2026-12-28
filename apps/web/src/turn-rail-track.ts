import type { RouterTurnsPage } from "@eevee/protocol";

export function turnScale(total: number, panelHeight: number) {
  const spacing = 24;
  const inset = 16;
  const length = Math.min((total - 1) * spacing, panelHeight - 64);
  const count = Math.min(total, 41, 1 + Math.floor(length / 14));
  const clamp = (turn: number) => Math.max(0, Math.min(total - 1, turn));
  const ticks = Array.from({ length: count }, (_, index) => {
    const start = Math.ceil(((2 * index - 1) * (total - 1)) / (2 * (count - 1)));
    const next = Math.ceil(((2 * index + 1) * (total - 1)) / (2 * (count - 1)));
    return { index, start: clamp(start), end: clamp(next - 1) };
  });
  const tick = (turn: number) => Math.round((turn * (count - 1)) / (total - 1));
  return {
    ticks,
    tick,
    height: length + 2 * inset,
    dense: total > count,
    offset: (turn: number) => inset + (tick(turn) * length) / (count - 1),
    at: (offset: number) => clamp(Math.round(((offset - inset) * (total - 1)) / length)),
    step(key: string, turn: number) {
      const page = Math.ceil(total / count);
      switch (key) {
        case "Home":
          return 0;
        case "End":
          return total - 1;
        case "ArrowUp":
        case "ArrowLeft":
          return clamp(turn - 1);
        case "ArrowDown":
        case "ArrowRight":
          return clamp(turn + 1);
        case "PageUp":
          return clamp(turn - page);
        case "PageDown":
          return clamp(turn + page);
        default:
          return;
      }
    },
  };
}

export function loadedTurnStart(
  page: RouterTurnsPage,
  latest: number | undefined,
  count: number | undefined,
) {
  const last = page.rows.at(-1);
  if (
    !count ||
    page.total < count ||
    !last ||
    last.turn !== page.total - 1 ||
    last.entryId !== latest
  )
    return;
  return page.total - count;
}

export function turnForEntry(page: RouterTurnsPage, entryId: number) {
  if (entryId > page.through) return;
  const match = page.rows.findLast((row) => row.entryId <= entryId);
  if (!match) return page.rows[0]?.turn === 0 ? 0 : undefined;
  if (match === page.rows.at(-1) && match.turn < page.total - 1 && entryId !== match.entryId)
    return;
  return match.turn;
}

export function loadTurnWindow(
  read: (signal: AbortSignal) => Promise<RouterTurnsPage>,
  receive: (page?: RouterTurnsPage) => void,
  delay: number,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(async () => {
    const page = await read(signal).catch(() => undefined);
    if (!signal.aborted) receive(page);
  }, delay);
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
