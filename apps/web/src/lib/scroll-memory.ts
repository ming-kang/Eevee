import { type RefObject, useLayoutEffect } from "react";

export function useScrollMemory(
  key: string,
  ref: RefObject<HTMLElement | null>,
  active = true,
  initial: "start" | "end" = "start",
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
    element.scrollTop = top;
    top = element.scrollTop;
    function record() {
      if (element?.clientHeight) top = element.scrollTop;
    }
    function save() {
      try {
        sessionStorage.setItem(id, String(top));
      } catch {}
    }
    element.addEventListener("scroll", record, { passive: true });
    window.addEventListener("pagehide", save);
    return () => {
      element.removeEventListener("scroll", record);
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [key, ref, active, initial]);
}
