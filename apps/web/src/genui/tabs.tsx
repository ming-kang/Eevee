import {
  isValidElement,
  type KeyboardEvent,
  type ReactElement,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flatten } from "./flow.tsx";
import { Body } from "./layout.tsx";
import type { GenuiProps } from "./props.ts";
import { panelIds } from "./tabs-data.ts";

type Panel = ReactElement<GenuiProps<"Tabs.Panel">>;

export const TabsPanel = ({ children }: GenuiProps<"Tabs.Panel">) => <Body>{children}</Body>;

export function Tabs({ label, value, onChange, children }: GenuiProps<"Tabs">) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const seen = useRef<{ tab: Element; place: string }>(undefined);
  const [picked, setPicked] = useState<string>();
  const parts = flatten(children).filter((part) => isValidElement(part));
  const panels = parts.filter((part): part is Panel => part.type === TabsPanel);
  const ids = panelIds(panels.map(({ key, props }) => ({ key, value: props.value })));
  const led = value !== undefined && onChange !== undefined;
  // The program's choice may have no panel, for now or at all. Showing another would contradict it.
  const open = led
    ? panels.findIndex(({ props }) => props.value === value)
    : Math.max(0, ids.indexOf(picked ?? ""));

  // Remembered from the start, so that panels added or moved later don't change what is open.
  const current = ids[open];
  if (current !== undefined && current !== picked) setPicked(current);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the tabs to watch change with the ids.
  useLayoutEffect(() => {
    const frame = list.current;
    const tab = frame?.children[open];
    if (!frame || !tab) {
      seen.current = undefined;
      return;
    }
    // Only when the tab moved: otherwise the user may be looking through the others.
    const reveal = () => {
      const { left, right, width } = frame.getBoundingClientRect();
      const box = tab.getBoundingClientRect();
      const place = [width, Math.round(box.left - left + frame.scrollLeft), box.width].join();
      if (seen.current?.tab === tab && seen.current.place === place) return;
      seen.current = { tab, place };
      if (box.left < left) frame.scrollLeft -= left - box.left;
      else if (box.right > right) frame.scrollLeft += box.right - right;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    for (const element of [frame, ...frame.children]) observer.observe(element);
    return () => observer.disconnect();
  }, [ids.join("\n"), open]);

  function pick(index: number) {
    if (index === open) return;
    if (led) onChange(panels[index]?.props.value);
    else setPicked(ids[index]);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const tabs = [...event.currentTarget.children];
    const from = tabs.indexOf(event.target as Element);
    const steps: Record<string, number> = {
      ArrowRight: from + 1,
      ArrowLeft: from - 1 + tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const step = steps[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const index = step % tabs.length;
    (tabs[index] as HTMLElement).focus();
    pick(index);
  }

  const others = parts.filter((part) => part.type !== TabsPanel);
  if (!panels.length) return others;
  return (
    <div className="genui-tabs">
      <div ref={list} role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {panels.map((panel, index) => (
          <button
            key={ids[index]}
            type="button"
            role="tab"
            id={`${id}-${index}`}
            aria-controls={index === open ? `${id}-panel` : undefined}
            aria-selected={index === open}
            tabIndex={index === Math.max(0, open) ? 0 : -1}
            onClick={() => pick(index)}
          >
            {panel.props.label}
          </button>
        ))}
      </div>
      {panels[open] && (
        <div
          role="tabpanel"
          id={`${id}-panel`}
          aria-labelledby={`${id}-${open}`}
          className="genui-stack"
        >
          {panels[open]}
        </div>
      )}
      {others}
    </div>
  );
}
