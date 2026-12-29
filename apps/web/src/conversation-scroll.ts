const BOTTOM_PIN_THRESHOLD_PX = 2;
const FOLLOW_COOLDOWN_MS = 150;
const UPWARD_SCROLL_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

type Panel = { scrollHeight: number; scrollTop: number; clientHeight: number };

type Measured = { getBoundingClientRect(): Pick<DOMRect, "top" | "bottom" | "left" | "right"> };
type ScrollBox = Measured & { scrollLeft: number; scrollTop: number };

const SCROLLERS = "pre, .thoughts-body, .worked-steps, .markdown-table, .tool-arguments";

export function innerScrollers(target: Element | null) {
  const boxes: HTMLElement[] = [];
  let box = target?.closest<HTMLElement>(SCROLLERS);
  while (box) {
    boxes.push(box);
    box = box.parentElement?.closest<HTMLElement>(SCROLLERS);
  }
  return boxes;
}

export function isInnerScroll(target: Element | null) {
  return innerScrollers(target).some((box) => box.scrollHeight > box.clientHeight + 1);
}

export function revealRange(range: Measured, scrollers: readonly ScrollBox[]) {
  for (const scroller of scrollers) {
    const hit = range.getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    if (hit.bottom > box.bottom || hit.top < box.top) scroller.scrollTop += hit.top - box.top - 12;
    if (hit.right > box.right || hit.left < box.left)
      scroller.scrollLeft += hit.left - box.left - 12;
  }
}

export function targetAlignment(height: number, outer: number, inner = outer) {
  return height > Math.min(outer, inner) ? "start" : "center";
}

export function beforePrepend(panel: HTMLElement) {
  // The leading tool group can merge into the previous page and lose its first step.
  const row = panel.querySelector<HTMLElement>(
    ".transcript-inner > :is(.message, .question-turn, .notice)[data-transcript-key]",
  );
  const height = panel.scrollHeight;
  const offset = () =>
    row ? row.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop : 0;
  const before = offset();
  return () => {
    const delta = row?.isConnected ? offset() - before : panel.scrollHeight - height;
    if (Math.abs(delta) >= 0.5) panel.scrollTop += delta;
  };
}

export function isPinnedToBottom(panel: Panel): boolean {
  return panel.scrollHeight - panel.clientHeight - panel.scrollTop <= BOTTOM_PIN_THRESHOLD_PX;
}

export function grewWhilePinned(
  panel: Panel,
  wasPinned: boolean,
  previousTop: number,
  previousHeight: number,
): boolean {
  return (
    wasPinned &&
    panel.scrollHeight > previousHeight &&
    panel.scrollTop >= previousTop &&
    !isPinnedToBottom(panel)
  );
}

export function isScrollUpKey(key: string): boolean {
  return UPWARD_SCROLL_KEYS.has(key);
}

export function followCooledDown(lastScrollUpAt: number, now: number): boolean {
  return now - lastScrollUpAt > FOLLOW_COOLDOWN_MS;
}
