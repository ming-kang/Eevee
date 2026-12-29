import { FAILED_TAG, isViewNode, UNKNOWN_TAG, type ViewNode } from "@eevee/genui";
import { Component, type ComponentType, createElement, Fragment, type ReactNode } from "react";
import { useI18n } from "../i18n.tsx";
import { REGISTRY } from "./registry.tsx";

type Handler = (...args: unknown[]) => unknown;
export type BuildOptions = {
  readonly streaming: boolean;
  /** Runs a handler of the program. `key` identifies the element it belongs to. */
  readonly run: (tag: string, key: string, handler: () => unknown) => void;
  readonly crashed: () => void;
};

// Parents read these children by type or props, so a boundary around them would hide them.
const READ_BY_PARENT = new Set([
  "Code",
  "Link",
  "Badge",
  "Tabs.Panel",
  "List.Item",
  "Mock.Row",
  "Mock.Col",
  "Mock.Box",
  "Mock.Overlay",
]);
const registry: Readonly<Record<string, ComponentType<never>>> = REGISTRY;

function Gap() {
  const { t } = useI18n();
  return <span className="genui-gap">{t("Can’t be shown")}</span>;
}

class Guard extends Component<
  { readonly children: ReactNode; readonly options: BuildOptions },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.options.crashed();
  }
  override componentDidUpdate(previous: { children: ReactNode }) {
    if (this.state.failed && previous.children !== this.props.children)
      this.setState({ failed: false });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    // While a reply streams, a component may be missing children that are still to come.
    return this.props.options.streaming ? null : <Gap />;
  }
}

function propValue(value: unknown, options: BuildOptions): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (isViewNode(value)) return toReact(value, options);
  if (Array.isArray(value)) return value.map((item) => propValue(item, options));
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, propValue(item, options)]),
  );
}

export function toReact(node: ViewNode, options: BuildOptions): ReactNode {
  if (typeof node === "string") return node;
  const { tag, key = "" } = node;
  const mark = tag.startsWith("Svg.");
  const children = node.children.map((child) =>
    (mark || tag === "Svg") && typeof child !== "string" && child.tag === FAILED_TAG
      ? null
      : toReact(child, options),
  );
  if (tag === "#fragment") return createElement(Fragment, { key }, children);
  const View = Object.hasOwn(registry, tag) ? registry[tag] : undefined;
  if (tag === UNKNOWN_TAG || tag === FAILED_TAG || !View) return <Gap key={key} />;
  const props: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(node.props))
    props[name] =
      typeof value === "function"
        ? (...args: unknown[]) => options.run(tag, key, () => (value as Handler)(...args))
        : propValue(value, options);
  if (children.length) props.children = children;
  const element = createElement(View as ComponentType<object>, { key, ...props });
  if (mark || READ_BY_PARENT.has(tag)) return element;
  return (
    <Guard key={key} options={options}>
      {element}
    </Guard>
  );
}
