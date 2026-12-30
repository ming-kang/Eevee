import { type RefObject, useEffectEvent, useLayoutEffect } from "react";
import { WheelSequence } from "./browse.ts";

export function useTurnWheel(
  scrollRef: RefObject<HTMLDivElement | null>,
  advance: (steps: number, y: number) => void,
) {
  const move = useEffectEvent(advance);
  useLayoutEffect(() => {
    const viewport = scrollRef.current?.parentElement;
    if (!viewport) return;
    const sequence = new WheelSequence();
    const reset = () => sequence.reset();
    function wheel(event: WheelEvent) {
      const { deltaMode, deltaY } = event;
      if (event.ctrlKey || !deltaY || !(event.target instanceof Element)) return;
      const rail = event.target.closest(".turn-rail");
      const steps = sequence.step(rail ? "rail" : "body", deltaY, deltaMode, event.timeStamp);
      if (steps === undefined) return;
      event.preventDefault();
      if (rail && steps) move(steps, event.clientY - rail.getBoundingClientRect().top);
    }
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    viewport.addEventListener("wheel", wheel, { ...options, passive: false });
    viewport.addEventListener("pointerdown", reset, options);
    viewport.addEventListener("keydown", reset, options);
    return () => controller.abort();
  }, [scrollRef]);
}
