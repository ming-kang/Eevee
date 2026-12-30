import { type RefObject, useLayoutEffect } from "react";

const IDLE_MS = 150;

function canScroll(el: HTMLElement, dy: number) {
  const max = el.scrollHeight - el.clientHeight;
  return max > 1 && (dy > 0 ? el.scrollTop < max - 1 : el.scrollTop > 1);
}

function detailAt(body: HTMLElement, event: WheelEvent) {
  const target = event.target as Element | null;
  const inner = target?.closest?.<HTMLElement>("[data-detail-scroll]");
  if (!inner || !body.contains(inner)) return;
  const r = inner.getBoundingClientRect();
  const { clientX: x, clientY: y } = event;
  if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return inner;
}

export function detailWheel(body: HTMLElement) {
  let owner = body;
  let lastTime = -Infinity;
  return (event: WheelEvent) => {
    if (
      !event.cancelable ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      event.buttons ||
      !event.deltaY
    )
      return;

    const inner = detailAt(body, event);
    const { deltaY, deltaMode, timeStamp } = event;
    if (timeStamp - lastTime > IDLE_MS) {
      owner = inner && canScroll(inner, deltaY) ? inner : body;
    }
    lastTime = timeStamp;
    const movable = canScroll(owner, deltaY);
    if (owner === body && !movable && !(inner && canScroll(inner, deltaY))) return;
    event.preventDefault();
    if (!movable || (owner !== body && owner !== inner)) return;
    const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? owner.clientHeight : 1;
    owner.scrollTop += deltaY * unit;
  };
}

export function useDetailWheel(bodyRef: RefObject<HTMLDivElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !enabled) return;
    // Chromium dispatches non-cancelable wheels on display: contents.
    const surface = body.hasAttribute("data-group-body") ? body : (body.parentElement ?? body);
    const onWheel = detailWheel(body);
    surface.addEventListener("wheel", onWheel, { passive: false });
    return () => surface.removeEventListener("wheel", onWheel);
  }, [bodyRef, enabled]);
}
