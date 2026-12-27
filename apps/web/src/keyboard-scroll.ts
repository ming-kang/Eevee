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
  const { overflowX, overflowY } = overflowOf(element);
  return (
    ((scrolls(overflowX) && element.scrollWidth > element.clientWidth) ||
      (scrolls(overflowY) && element.scrollHeight > element.clientHeight)) &&
    !element.querySelector(FOCUSABLE)
  );
}

export function updateTabStops<T extends Scroller>(
  elements: readonly T[],
  overflowOf: (element: Scroller) => Overflow,
): void {
  for (let i = elements.length - 1; i >= 0; i--) {
    const element = elements[i];
    if (!element) continue;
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

function renderedElements(root: Document | ShadowRoot, elements: HTMLElement[] = []) {
  for (const element of root.querySelectorAll<HTMLElement>("*")) {
    if (!element.checkVisibility({ contentVisibilityAuto: true })) continue;
    elements.push(element);
    if (element.shadowRoot) renderedElements(element.shadowRoot, elements);
  }
  return elements;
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
