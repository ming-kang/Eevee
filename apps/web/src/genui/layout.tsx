import { ChevronRight } from "lucide-react";
import {
  isValidElement,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useId,
  useState,
} from "react";
import { Badge, Code, Link, Text } from "./content.tsx";
import { flatten, Stack } from "./flow.tsx";
import type { GenuiProps } from "./props.ts";

const JOINS = new Set<unknown>([Code, Link, Badge]);
/** Lays out children as blocks, so loose text reads the same at the root as inside a container. */
export const Body = ({ children }: { children?: ReactNode }) => (
  <Stack paragraph={Text} joins={JOINS}>
    {children}
  </Stack>
);

export function Card({ title, children }: GenuiProps<"Card">) {
  const id = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would add form semantics and default styles.
    <div className="genui-card genui-stack" role="group" aria-labelledby={title ? id : undefined}>
      {title && (
        <h4 id={id} className="genui-title">
          {title}
        </h4>
      )}
      <Body>{children}</Body>
    </div>
  );
}

export const Row = ({ justify, children }: GenuiProps<"Row">) => (
  <div className="genui-row" data-justify={justify}>
    {children}
  </div>
);

export const Column = ({ children }: GenuiProps<"Column">) => (
  <div className="genui-stack genui-column">
    <Body>{children}</Body>
  </div>
);

export function Grid({ cols = 2, children }: GenuiProps<"Grid">) {
  const columns = Math.max(1, Math.min(4, Math.round(cols)));
  return (
    <div
      className="genui-grid"
      data-cols={columns}
      style={{ "--cols": columns } as Record<string, number>}
    >
      {children}
    </div>
  );
}

export const TabsPanel = ({ children }: GenuiProps<"Tabs.Panel">) => <Body>{children}</Body>;

export function Tabs({ children }: GenuiProps<"Tabs">) {
  const id = useId();
  const panels = flatten(children).filter(
    (child): child is ReactElement<GenuiProps<"Tabs.Panel">> =>
      isValidElement(child) && child.type === TabsPanel,
  );
  const [picked, setPicked] = useState(0);
  const current = Math.min(picked, panels.length - 1);
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const steps: Record<string, number> = {
      ArrowRight: current + 1,
      ArrowLeft: current - 1 + panels.length,
      Home: 0,
      End: panels.length - 1,
    };
    const next = steps[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const index = next % panels.length;
    setPicked(index);
    event.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[index]?.focus();
  }
  if (!panels.length) return null;
  return (
    <div className="genui-tabs">
      <div role="tablist" onKeyDown={onKeyDown}>
        {panels.map((panel, index) => (
          <button
            key={panel.key}
            type="button"
            role="tab"
            id={`${id}-${index}`}
            aria-controls={`${id}-panel`}
            aria-selected={index === current}
            tabIndex={index === current ? 0 : -1}
            onClick={() => setPicked(index)}
          >
            {panel.props.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={`${id}-${current}`}
        className="genui-stack"
      >
        {panels[current]}
      </div>
    </div>
  );
}

export const Details = ({ title, children }: GenuiProps<"Details">) => (
  <details className="genui-details">
    <summary>
      <ChevronRight aria-hidden="true" />
      <span>{title}</span>
    </summary>
    <div className="genui-stack">
      <Body>{children}</Body>
    </div>
  </details>
);
