const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  " ",
]);

export function enableScrollbars(root: Document | ShadowRoot): () => void {
  let path: EventTarget[] = [];
  let active: Element | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    active?.removeAttribute("data-scrolling");
    active = undefined;
    path = [];
  };
  const intent = (event: Event) => {
    if (event instanceof KeyboardEvent && !SCROLL_KEYS.has(event.key)) return;
    path = event.composedPath();
    clearTimeout(timer);
    timer = setTimeout(clear, 650);
  };
  const scroll = ({ target }: Event) => {
    if (!target || !path.includes(target) || !(target instanceof Element)) return;
    path = [];
    if (active === target) return;
    active?.removeAttribute("data-scrolling");
    target.setAttribute("data-scrolling", "");
    active = target;
  };
  const controller = new AbortController();
  const options = { passive: true, capture: true, signal: controller.signal };
  for (const type of ["wheel", "touchmove", "keydown"])
    root.addEventListener(type, intent, options);
  root.addEventListener("scroll", scroll, options);
  return () => {
    controller.abort();
    clearTimeout(timer);
    clear();
  };
}
