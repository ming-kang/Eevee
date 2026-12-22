const MARK = "data-keyboard-scroll";
const FOCUSABLE = [
  "a[href]",
  "summary",
  ":is(button, input, select, textarea):enabled",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex^='-'])",
].join();

type Scroller = Pick<
  HTMLElement,
  | "scrollWidth"
  | "scrollHeight"
  | "clientWidth"
  | "clientHeight"
  | "hasAttribute"
  | "setAttribute"
  | "removeAttribute"
  | "querySelector"
>;
type Overflow = Pick<CSSStyleDeclaration, "overflowX" | "overflowY">;

const scrolls = (overflow: string) => overflow === "auto" || overflow === "scroll";

function needsTabStop(element: Scroller, overflowOf: (element: Scroller) => Overflow): boolean {
  const wide = element.scrollWidth > element.clientWidth;
  const tall = element.scrollHeight > element.clientHeight;
  if (!wide && !tall) return false;
  const { overflowX, overflowY } = overflowOf(element);
  return (
    ((wide && scrolls(overflowX)) || (tall && scrolls(overflowY))) &&
    !element.querySelector(FOCUSABLE)
  );
}

export function updateTabStops<T extends Scroller>(
  elements: readonly T[],
  overflowOf: (element: Scroller) => Overflow,
): void {
  for (const element of elements.toReversed()) {
    const marked = element.hasAttribute(MARK);
    if (!marked && element.hasAttribute("tabindex")) continue;
    const needed = needsTabStop(element, overflowOf);
    if (needed === marked) continue;
    if (needed) {
      element.setAttribute(MARK, "");
      element.setAttribute("tabindex", "0");
    } else {
      element.removeAttribute(MARK);
      element.removeAttribute("tabindex");
    }
  }
}

function renderedElements(root: Document | ShadowRoot): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("*")]
    .filter((element) => element.checkVisibility({ contentVisibilityAuto: true }))
    .flatMap((element) =>
      element.shadowRoot ? [element, ...renderedElements(element.shadowRoot)] : [element],
    );
}

// Safari's Tab skips a scroll container with nothing focusable inside.
export function enableKeyboardScroll(): void {
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Tab")
        updateTabStops(renderedElements(document), (element) =>
          getComputedStyle(element as HTMLElement),
        );
    },
    true,
  );
}
