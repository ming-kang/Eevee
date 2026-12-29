import { type ViewNode, viewMarkdown } from "@eevee/genui";
import type { ReactNode } from "react";
import { useLocale } from "../../i18n.ts";
import { labels } from "../labels.ts";

type Element = Exclude<ViewNode, string>;

function part(node: ViewNode): ReactNode {
  if (typeof node === "string") return null;
  const { key, tag, props: p, children } = node;
  const grow = Math.min(24, Math.max(0.1, Number(p.size ?? 1)));
  const label = typeof p.label === "string" ? <span>{p.label}</span> : null;
  if (tag === "Mock.Box")
    return (
      <div key={key} className="md-mock-box" data-tone={p.tone} style={{ flexGrow: grow }}>
        {label}
      </div>
    );
  if (tag === "Mock.Overlay") {
    const cover = Math.max(10, Math.min(100, Number(p.cover ?? 50)));
    const side = String(p.side ?? "bottom");
    const size = side === "center" ? `${Math.sqrt(cover) * 10}%` : `${cover}%`;
    return (
      <div
        key={key}
        className="md-mock-overlay"
        data-side={side}
        data-tone={p.tone}
        style={{
          height: side === "right" ? "100%" : size,
          width: side === "bottom" ? "100%" : size,
        }}
      >
        {label}
        {children.map(part)}
      </div>
    );
  }
  return (
    <div key={key} className="md-mock-group" style={{ flexGrow: grow }}>
      {label}
      <div className={tag === "Mock.Row" ? "md-mock-row" : "md-mock-col"}>{children.map(part)}</div>
    </div>
  );
}

export function Wireframe({ node }: { node: Element }) {
  const t = labels[useLocale()];
  const overlay = (child: ViewNode) => typeof child === "object" && child.tag === "Mock.Overlay";
  const layers = node.children.filter(overlay);
  const names = viewMarkdown({ tag: "#fragment", props: {}, children: [node] });
  return (
    <div
      className="md-mock"
      role="img"
      aria-label={`${t.wireframe}: ${names}`}
      data-frame={node.props.frame}
    >
      <div className="md-mock-col" data-covered={layers.length > 0}>
        {node.children.filter((child) => !overlay(child)).map(part)}
      </div>
      {layers.map(part)}
    </div>
  );
}
