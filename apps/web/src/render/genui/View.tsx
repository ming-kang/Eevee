import { type ViewNode, viewMarkdown, withUnit } from "@eevee/genui";
import { type ProjectId, parseEeveeRef } from "@eevee/protocol";
import { Fragment, type ReactNode } from "react";
import { Button } from "../../ui/index.ts";
import { Formula } from "../Formula.tsx";
import { MarkdownImage } from "../MarkdownImage.tsx";
import { MarkdownLink } from "../MarkdownLink.tsx";
import { TicketCard } from "../TicketCard.tsx";
import { Chart, Sparkline } from "./Chart.tsx";
import { Comparison } from "./Comparison.tsx";
import { Control, Tabs } from "./Controls.tsx";
import { DataTable } from "./DataTable.tsx";
import { Drawing } from "./Drawing.tsx";
import { Calendar, Timeline } from "./Schedule.tsx";
import { Wireframe } from "./Wireframe.tsx";

type Context = { projectId?: ProjectId };

export function renderView(node: ViewNode, context: Context, inline = false): ReactNode {
  if (typeof node === "string") return node;
  const { tag, key, props: p } = node;
  const { projectId } = context;
  const render = (child: ViewNode) => renderView(child, context, tag === "Text");
  const content = () => node.children.map(render);
  const tone = typeof p.tone === "string" ? p.tone : undefined;
  switch (tag) {
    case "#fragment":
      return <Fragment key={key}>{content()}</Fragment>;
    case "Card": {
      const title = String(p.title ?? "");
      const select = p.onClick;
      return (
        <div key={key} className="md-g-stack md-g-card" data-selected={p.selected === true}>
          {typeof select === "function" ? (
            <Button variant="subtle" aria-pressed={!!p.selected} onClick={() => select()}>
              <span>{title}</span>
            </Button>
          ) : (
            title && <strong>{title}</strong>
          )}
          {content()}
        </div>
      );
    }
    case "Row":
      return (
        <div key={key} className="md-g-row" data-justify={p.justify}>
          {content()}
        </div>
      );
    case "Tabs":
      return <Tabs key={key} node={node} render={render} />;
    case "Tabs.Panel":
    case "Column":
      return (
        <div key={key} className="md-g-stack">
          {content()}
        </div>
      );
    case "Grid":
      return (
        <div
          key={key}
          className="md-g-grid"
          style={{
            gridTemplateColumns: `repeat(${Math.max(1, Math.min(4, Math.trunc(Number(p.cols ?? 2))))},minmax(0,1fr))`,
          }}
        >
          {content()}
        </div>
      );
    case "Details":
      return (
        <details key={key}>
          <summary>{String(p.title)}</summary>
          <div className="md-g-stack">{content()}</div>
        </details>
      );
    case "Text":
      return (
        <div
          key={key}
          className="md-g-text"
          data-tone={tone}
          data-muted={!!p.muted}
          data-strong={!!p.strong}
        >
          {content()}
        </div>
      );
    case "Code":
      return <code key={key}>{content()}</code>;
    case "Badge":
      return (
        <span key={key} className="md-g-badge" data-tone={tone}>
          {content()}
        </span>
      );
    case "Alert":
      return (
        <div key={key} className="md-g-alert" data-tone={tone}>
          {content()}
        </div>
      );
    case "Stat":
      return (
        <span key={key} className="md-g-stat" data-tone={tone}>
          <span>{String(p.label)}</span>
          <strong>{withUnit(String(p.value), String(p.unit ?? ""))}</strong>
          {typeof p.note === "string" && <span>{p.note}</span>}
        </span>
      );
    case "Progress": {
      const max = Number(p.max ?? 100);
      const value = Number(p.value);
      return (
        <label key={key} className="md-g-control" data-tone={tone}>
          {String(p.label)}
          <progress value={value} max={max} />
          {max > 0 ? `${Math.round((100 * value) / max)}%` : "—"}
        </label>
      );
    }
    case "Formula":
      return <Formula key={key} text={String(p.tex)} display={!inline} />;
    case "List":
      return p.ordered ? <ol key={key}>{content()}</ol> : <ul key={key}>{content()}</ul>;
    case "List.Item":
      return <li key={key}>{content()}</li>;
    case "Figure":
      return (
        <figure key={key}>
          {content()}
          <figcaption>{String(p.caption)}</figcaption>
        </figure>
      );
    case "Image":
      return (
        <MarkdownLink key={key} href={String(p.src)} projectId={projectId}>
          <MarkdownImage src={String(p.src)} alt={String(p.alt)} projectId={projectId} linked />
        </MarkdownLink>
      );
    case "Link":
      return (
        <MarkdownLink key={key} href={String(p.href)} projectId={projectId}>
          {node.children.length ? content() : String(p.href)}
        </MarkdownLink>
      );
    case "Ticket": {
      const href = String(p.href);
      const ref = parseEeveeRef(href);
      if (projectId && ref?.kind === "ticket" && (!ref.projectId || ref.projectId === projectId))
        return <TicketCard key={key} projectId={projectId} ticketId={ref.ticketId} />;
      return (
        <MarkdownLink key={key} href={href} projectId={projectId}>
          {href}
        </MarkdownLink>
      );
    }
    case "Button":
    case "Select":
    case "Input":
    case "Slider":
    case "Steps":
    case "Number":
    case "Checkbox":
    case "DatePicker":
    case "TimePicker":
      return (
        <Control key={key} tag={tag} props={p}>
          {content()}
        </Control>
      );
    case "Table":
      return <DataTable key={key} node={node} render={render} />;
    case "Chart":
      return <Chart key={key} node={node} render={render} />;
    case "Sparkline":
      return <Sparkline key={key} node={node} />;
    case "Calendar":
      return <Calendar key={key} node={node} />;
    case "Timeline":
      return <Timeline key={key} node={node} />;
    case "Mock":
      return <Wireframe key={key} node={node} />;
    case "Diff":
      return <Comparison key={key} node={node} />;
    case "Svg":
      return <Drawing key={key} node={node} />;
    default:
      return (
        <span key={key} className="md-g-text">
          {viewMarkdown({ tag: "#fragment", props: {}, children: [node] }) || "…"}
        </span>
      );
  }
}
