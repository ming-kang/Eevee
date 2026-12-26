import { ChevronRight } from "lucide-react";
import { type ReactNode, useId } from "react";
import { Badge, Code, Link, Text } from "./content.tsx";
import { Stack } from "./flow.tsx";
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
