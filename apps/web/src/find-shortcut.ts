const TRANSCRIPT = ".transcript-frame";
const DOCUMENT = "[data-document-find]";

let touched: Element | undefined;
globalThis.window?.addEventListener(
  "pointerdown",
  ({ target }) => {
    if (target instanceof Element) touched = target;
  },
  { capture: true, passive: true },
);

const reach = (view: HTMLElement) => (view.matches(TRANSCRIPT) ? view.parentElement : view);

export function answersFind(event: KeyboardEvent, view: HTMLElement | null) {
  if (
    !view ||
    event.defaultPrevented ||
    event.isComposing ||
    (!event.ctrlKey && !event.metaKey) ||
    event.altKey ||
    event.shiftKey ||
    event.key.toLowerCase() !== "f" ||
    document.activeElement?.closest("dialog[open]")
  )
    return false;
  const visible = Array.from(
    document.querySelectorAll<HTMLElement>(`${TRANSCRIPT}, ${DOCUMENT}`),
  ).filter((element) => !element.closest("[hidden], [inert]") && element.clientHeight > 0);
  const holding = (node: Element | null | undefined) =>
    node && visible.find((element) => reach(element)?.contains(node));
  const target = holding(document.activeElement) ?? holding(touched) ?? visible[0];
  return target === view;
}
