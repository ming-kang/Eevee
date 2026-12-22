import { ListTree } from "lucide-react";
import { type KeyboardEvent, type RefObject, useLayoutEffect, useState } from "react";
import { outlineDepths } from "./heading-anchor.ts";
import { useI18n } from "./i18n.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { nextSelectIndex } from "./select-core.ts";

type OutlineEntry = {
  readonly heading: HTMLElement;
  readonly text: string;
  readonly depth: number;
};

function readOutline(scope: HTMLElement | null): OutlineEntry[] {
  const headings = Array.from(
    scope?.querySelectorAll<HTMLElement>(".document-prose .markdown :is(h1, h2, h3, h4, h5, h6)") ??
      [],
  );
  const depths = outlineDepths(headings.map(({ tagName }) => Number(tagName.slice(1))));
  return headings.map((heading, index) => ({
    heading,
    text: heading.textContent.trim(),
    depth: depths[index] ?? 0,
  }));
}

function currentIndex(entries: readonly OutlineEntry[], scope: HTMLElement | null) {
  const top = scope?.querySelector(".document-prose")?.getBoundingClientRect().top ?? 0;
  const next = entries.findIndex(({ heading }) => heading.getBoundingClientRect().top > top + 24);
  return Math.max(0, (next < 0 ? entries.length : next) - 1);
}

export function DocumentOutline({ scope }: { scope: RefObject<HTMLElement | null> }) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover(
    "down",
    288,
    220,
    "end",
  );
  const [entries, setEntries] = useState<readonly OutlineEntry[]>([]);
  const [current, setCurrent] = useState(0);
  const rows = () => Array.from(popover.current?.querySelectorAll<HTMLElement>("button") ?? []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus moves only when the menu opens.
  useLayoutEffect(() => {
    if (!open) return;
    const row = rows()[current];
    row?.focus();
    row?.scrollIntoView({ block: "center" });
  }, [open]);
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = rows();
    const next = nextSelectIndex(
      event.key,
      items.indexOf(event.target as HTMLElement),
      items.length,
    );
    if (next === undefined) return;
    event.preventDefault();
    items[next]?.focus();
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="icon"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("Outline")}
        title={t("Outline")}
        onClick={() => {
          const found = readOutline(scope.current);
          setEntries(found);
          setCurrent(currentIndex(found, scope.current));
          setOpen(!open);
        }}
      >
        <ListTree />
      </button>
      {open && (
        <div
          ref={popover}
          popover="manual"
          role="menu"
          className="picker-surface picker-popover document-outline"
          style={position}
          aria-label={t("Outline")}
          onKeyDown={onKeyDown}
        >
          {entries.map(({ heading, text, depth }, index) => (
            <button
              // biome-ignore lint/suspicious/noArrayIndexKey: headings follow document order.
              key={index}
              type="button"
              role="menuitem"
              className="picker-row"
              aria-current={index === current || undefined}
              style={{ paddingInlineStart: `${0.625 + Math.min(depth, 4) * 0.875}rem` }}
              onClick={() => {
                close();
                heading.tabIndex = -1;
                heading.focus({ preventScroll: true });
                heading.scrollIntoView({ block: "start" });
              }}
            >
              <span className="truncate">{text}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
