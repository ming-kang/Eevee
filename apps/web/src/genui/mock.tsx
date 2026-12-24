import { isValidElement, type ReactNode } from "react";
import { useI18n } from "../i18n.tsx";
import { flatten } from "./flow.tsx";
import type { GenuiProps } from "./props.ts";

type Labeled = { readonly label?: string; readonly children?: ReactNode };

const between = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const share = (size = 1) => ({ flexGrow: between(size, 0.1, 24) });

const labelsOf = (children: ReactNode): string[] =>
  flatten(children).flatMap((child) =>
    isValidElement<Labeled>(child)
      ? [...(child.props.label ? [child.props.label] : []), ...labelsOf(child.props.children)]
      : [],
  );

const isOverlay = (part: ReactNode) => isValidElement(part) && part.type === MockOverlay;

export function Mock({ frame = "desktop", children }: GenuiProps<"Mock">) {
  const { t } = useI18n();
  const parts = flatten(children);
  const overlays = parts.filter(isOverlay);
  return (
    <div
      className="genui-mock"
      data-frame={frame}
      role="img"
      aria-label={t("Wireframe: {names}", { names: labelsOf(children).join(", ") })}
    >
      <div className="genui-mock-col" data-under={overlays.length > 0 || undefined}>
        {parts.filter((part) => !isOverlay(part))}
      </div>
      {overlays}
    </div>
  );
}

function Group({
  direction,
  label,
  size,
  children,
}: GenuiProps<"Mock.Row"> & { direction: "row" | "col" }) {
  if (!label)
    return (
      <div className={`genui-mock-${direction}`} style={share(size)}>
        {children}
      </div>
    );
  return (
    <div className="genui-mock-group" style={share(size)}>
      <span>{label}</span>
      <div className={`genui-mock-${direction}`}>{children}</div>
    </div>
  );
}
export const MockRow = (props: GenuiProps<"Mock.Row">) => <Group direction="row" {...props} />;
export const MockCol = (props: GenuiProps<"Mock.Col">) => <Group direction="col" {...props} />;

export const MockBox = ({ label, size, tone = "neutral" }: GenuiProps<"Mock.Box">) => (
  <div className="genui-mock-box" data-tone={tone} style={share(size)}>
    <div>{label && <span>{label}</span>}</div>
  </div>
);

export function MockOverlay({
  label,
  side = "bottom",
  cover = 50,
  tone = "neutral",
  children,
}: GenuiProps<"Mock.Overlay">) {
  const part = between(cover, 10, 100) / 100;
  const each = `${Math.sqrt(part) * 100}%`;
  const size = {
    bottom: { height: `${part * 100}%` },
    right: { width: `${part * 100}%` },
    center: { width: each, height: each },
  }[side];
  const filled = flatten(children).length > 0;
  return (
    <div className="genui-mock-overlay" data-side={side} data-tone={tone} style={size}>
      {label && <span data-alone={!filled || undefined}>{label}</span>}
      {filled && <div className="genui-mock-col">{children}</div>}
    </div>
  );
}
