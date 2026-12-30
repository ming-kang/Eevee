import { type RefObject, useLayoutEffect } from "react";

export function watchScroll(
  element: EventTarget & Pick<HTMLElement, "scrollTop" | "clientHeight">,
  desired: number,
  content?: HTMLElement,
) {
  element.scrollTop = desired;
  let top = element.scrollTop;
  const inputs = ["pointerdown", "wheel", "keydown"];
  let observer: ResizeObserver | undefined;
  function cancel() {
    if (!observer) return;
    observer.disconnect();
    observer = undefined;
    for (const event of inputs) element.removeEventListener(event, cancel);
  }
  function record() {
    if (!element.clientHeight || top === element.scrollTop) return;
    cancel();
    top = element.scrollTop;
  }
  if (content && desired > top) {
    observer = new ResizeObserver(() => {
      record();
      if (!observer) return;
      element.scrollTop = desired;
      top = element.scrollTop;
      if (top >= desired) cancel();
    });
    observer.observe(content);
    for (const event of inputs) element.addEventListener(event, cancel, { passive: true });
  }
  element.addEventListener("scroll", record, { passive: true });
  return {
    position: () => (observer ? desired : top),
    stop() {
      element.removeEventListener("scroll", record);
      cancel();
    },
  };
}

export function useScrollMemory(
  key: string,
  ref: RefObject<HTMLElement | null>,
  active = true,
  initial: "start" | "end" = "start",
  content?: RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const id = `eevee:scroll:${key}`;
    let top = initial === "end" ? element.scrollHeight : 0;
    try {
      const saved = sessionStorage.getItem(id);
      if (saved !== null) top = Number(saved) || 0;
    } catch {}
    const memory = watchScroll(element, top, content?.current ?? undefined);
    function save() {
      try {
        sessionStorage.setItem(id, String(memory.position()));
      } catch {}
    }
    window.addEventListener("pagehide", save);
    return () => {
      window.removeEventListener("pagehide", save);
      save();
      memory.stop();
    };
  }, [key, ref, active, initial, content]);
}
