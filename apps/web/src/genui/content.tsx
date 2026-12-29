import { unitParts } from "@eevee/genui";
import { ArrowUpRight, CircleCheck, Info, OctagonAlert, TriangleAlert } from "lucide-react";
import { useEffect, useId, useReducer, useState } from "react";
import { addressOf } from "../address.ts";
import { ticketState } from "../board.ts";
import { TicketStateIcon, TicketStatus } from "../board-shared.tsx";
import { parseEeveeRef } from "../eevee-links.ts";
import { useI18n } from "../i18n.tsx";
import { isKatexReady, loadKatex, renderFormula } from "../render-markdown.ts";
import { useRichMarkdown } from "../rich-markdown.tsx";
import { Flow, InlineFlow, useInline } from "./flow.tsx";
import { useBlockFileSource } from "./image.tsx";
import type { GenuiProps } from "./props.ts";
import { useFormat } from "./use-format.ts";

export function Text({ strong, muted, tone, children }: GenuiProps<"Text">) {
  const inline = useInline();
  const Tag = inline ? "span" : "div";
  return (
    <Tag
      // A <p> can't hold everything a Text may, such as a Figure.
      role={inline ? undefined : "paragraph"}
      className="genui-text"
      data-strong={strong || undefined}
      data-muted={muted || undefined}
      data-tone={tone}
    >
      <InlineFlow>{children}</InlineFlow>
    </Tag>
  );
}

export const Code = ({ children }: GenuiProps<"Code">) => (
  <code className="genui-code">{children}</code>
);

export function Formula({ tex }: GenuiProps<"Formula">) {
  const inline = useInline();
  const [ready, setReady] = useState(isKatexReady);
  useEffect(() => {
    if (!ready) void loadKatex().then(() => setReady(isKatexReady()));
  }, [ready]);
  const Tag = inline ? "span" : "div";
  return (
    <Tag
      className="genui-formula"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: the Markdown renderer escapes TeX and disables trusted commands.
      dangerouslySetInnerHTML={{ __html: renderFormula(tex, !inline, 10) }}
    />
  );
}

export const Badge = ({ tone = "neutral", children }: GenuiProps<"Badge">) => (
  <span className="genui-badge" data-tone={tone}>
    {children}
  </span>
);

export function Link({ href, children }: GenuiProps<"Link">) {
  const env = useRichMarkdown();
  const ref = parseEeveeRef(href, useBlockFileSource());
  if (ref)
    return (
      <a
        className="genui-link"
        data-place-link={href}
        href={env && addressOf(ref, env.projectId, undefined, env.workspaces)}
      >
        {children}
      </a>
    );
  if (!URL.canParse(href) || !/^https?:/i.test(href)) return <span>{children}</span>;
  return (
    <a className="genui-link" href={href} target="_blank" rel="noopener noreferrer" title={href}>
      {children}
      <small>
        {new URL(href).host}
        <ArrowUpRight aria-hidden="true" />
      </small>
    </a>
  );
}

export function List({ ordered, children }: GenuiProps<"List">) {
  const Tag = ordered ? "ol" : "ul";
  return <Tag className="genui-list">{children}</Tag>;
}

export const ListItem = ({ children }: GenuiProps<"List.Item">) => (
  <li>
    <Flow>{children}</Flow>
  </li>
);

const ALERT_ICON = {
  neutral: Info,
  accent: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  danger: OctagonAlert,
};

export function Alert({ tone = "warning", children }: GenuiProps<"Alert">) {
  const Icon = ALERT_ICON[tone];
  return (
    <div className="genui-alert" data-tone={tone} role="status">
      <Icon aria-hidden="true" />
      <div>
        <Flow>{children}</Flow>
      </div>
    </div>
  );
}

export function Stat({ label, value, unit, note, tone }: GenuiProps<"Stat">) {
  const { quantity } = useFormat();
  const [before, shown, after] = unitParts(
    typeof value === "number" ? quantity(value) : String(value),
    unit,
  );
  return (
    <dl className="genui-stat" data-tone={tone}>
      <dt>{label}</dt>
      <dd>
        {before}
        {shown}
        {after && <small>{after}</small>}
      </dd>
      {note && <dd className="genui-note">{note}</dd>}
    </dl>
  );
}

export function Progress({ value, max = 100, label, tone = "neutral" }: GenuiProps<"Progress">) {
  const id = useId();
  const { quantity } = useFormat();
  const measured = max > 0;
  const share = measured ? Math.max(0, Math.min(1, value / max)) : 0;
  return (
    <div className="genui-progress" data-tone={tone}>
      <div className="genui-field-head">
        <span id={id}>{label}</span>
        <output>
          {!measured
            ? "—"
            : max === 100
              ? quantity(value, "%")
              : `${quantity(value)} / ${quantity(max)}`}
        </output>
      </div>
      <div
        role="progressbar"
        aria-labelledby={id}
        aria-valuemin={0}
        aria-valuemax={measured ? max : undefined}
        aria-valuenow={measured ? Math.min(max, Math.max(0, value)) : undefined}
        aria-valuetext={measured ? undefined : "—"}
      >
        <span style={{ width: `${share * 100}%` }} />
      </div>
    </div>
  );
}

export function Ticket({ href }: GenuiProps<"Ticket">) {
  const { t } = useI18n();
  const env = useRichMarkdown();
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const ref = parseEeveeRef(href);
  const id =
    ref?.kind === "ticket" && (!ref.projectId || ref.projectId === env?.projectId)
      ? ref.ticketId
      : undefined;
  const ticket = id && env?.tickets.get(id);
  const wanted = ticket ? undefined : id;
  const watchTicket = env?.watchTicket;
  useEffect(() => (wanted ? watchTicket?.(wanted, refresh) : undefined), [wanted, watchTicket]);

  if (!env || ref?.kind !== "ticket" || (id && !ticket && env.isTicketGone(id)))
    return (
      <span className="genui-ticket" data-missing="true">
        <Info aria-hidden="true" />
        <span>{id ?? href.replace(/^eevee:/, "")}</span>
        <small>{t("No longer exists")}</small>
      </span>
    );
  const state = ticket && ticketState(ticket, env.waitingTickets?.has(ticket.id));
  return (
    <a
      className="genui-ticket"
      data-place-link={href}
      href={addressOf(ref, env.projectId, undefined, env.workspaces)}
      title={ticket?.preview || ticket?.title}
    >
      {state ? <TicketStateIcon state={state} /> : <Info aria-hidden="true" />}
      <span>{ticket?.title ?? ref.ticketId}</span>
      {ticket?.preview && (
        <small
          style={{
            marginLeft: "auto",
            flexShrink: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {ticket.preview}
        </small>
      )}
      {state && <TicketStatus state={state} />}
    </a>
  );
}
