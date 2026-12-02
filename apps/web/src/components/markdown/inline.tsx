import { CheckIcon, ContentCopyIcon } from "@earendil-works/elanor-icons-react";
import { Emphasis, Link, Strong } from "@earendil-works/elanor-react";
import { TICKET_ID_PATTERN, type TicketId } from "@eevee/protocol";
import type { MarkedToken, Token } from "marked";
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n.ts";
import { copyToClipboard } from "../../lib/markdown-utils.ts";
import { showToast } from "../../lib/toasts.ts";
import { EvTooltip } from "../EvTooltip.tsx";

const MARKED_TOKEN_TYPES: ReadonlySet<string> = new Set<MarkedToken["type"]>([
  "blockquote",
  "br",
  "checkbox",
  "code",
  "codespan",
  "def",
  "del",
  "em",
  "escape",
  "heading",
  "hr",
  "html",
  "image",
  "link",
  "list",
  "list_item",
  "paragraph",
  "space",
  "strong",
  "table",
  "text",
]);

export function isMarkedToken(token: Token): token is MarkedToken {
  return MARKED_TOKEN_TYPES.has(token.type);
}

function safeHref(href: string | null | undefined): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (/^(?:https?:|mailto:|#)/i.test(trimmed)) return trimmed;
  return undefined;
}

function CopyableInlineCode({ text }: { readonly text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleClick = useCallback(async () => {
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopied(true);
    showToast(t("transcript.copied"));
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1200);
  }, [text, t]);

  return (
    <EvTooltip
      content={copied ? t("transcript.copied") : t("transcript.inlineCodeCopyTitle")}
      side="top"
    >
      <button
        type="button"
        className="ev-inline-code-btn"
        data-copied={copied || undefined}
        onClick={handleClick}
      >
        <code className="ev-inline-code-text">{text}</code>
        <span className="ev-inline-code-icon" aria-hidden="true">
          {copied ? (
            <CheckIcon width={11} height={11} />
          ) : (
            <ContentCopyIcon width={11} height={11} />
          )}
        </span>
      </button>
    </EvTooltip>
  );
}

const TICKET_MENTION_RE = new RegExp(`(^|[^\\w/:-])(@?${TICKET_ID_PATTERN})\\b`, "g");
const EXACT_TICKET_MENTION_RE = new RegExp(`^@?(${TICKET_ID_PATTERN})$`);

export function renderTicketMentionsInText(
  text: string,
  prefix: string,
  onInspectTicket: ((ticketId: TicketId) => void) | undefined,
): ReactNode {
  if (!onInspectTicket || !text.includes("ticket-")) return text;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let matchIdx = 0;
  TICKET_MENTION_RE.lastIndex = 0;
  let match = TICKET_MENTION_RE.exec(text);
  while (match !== null) {
    const lead = match[1] ?? "";
    const token = match[2] ?? "";
    const tokenStart = match.index + lead.length;
    if (tokenStart > lastIndex) {
      parts.push(text.slice(lastIndex, tokenStart));
    }
    const ticketId = (token.startsWith("@") ? token.slice(1) : token) as TicketId;
    parts.push(
      <button
        key={`${prefix}.t.${matchIdx++}.${ticketId}`}
        type="button"
        className="ev-ticket-mention-pill"
        onClick={() => onInspectTicket(ticketId)}
      >
        @{ticketId}
      </button>,
    );
    lastIndex = tokenStart + token.length;
    match = TICKET_MENTION_RE.exec(text);
  }
  if (parts.length === 0) return text;
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts;
}

export function renderInline(
  tokens: readonly Token[] | undefined,
  prefix: string,
  onInspectTicket?: (ticketId: TicketId) => void,
): ReactNode {
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((token, index) => {
    const key = `${prefix}.${index}`;
    if (!isMarkedToken(token)) return token.raw;
    switch (token.type) {
      case "text":
        return token.tokens ? (
          <Fragment key={key}>{renderInline(token.tokens, key, onInspectTicket)}</Fragment>
        ) : (
          <Fragment key={key}>
            {renderTicketMentionsInText(token.text, key, onInspectTicket)}
          </Fragment>
        );
      case "escape":
        return token.text;
      case "strong":
        return <Strong key={key}>{renderInline(token.tokens, key, onInspectTicket)}</Strong>;
      case "em":
        return <Emphasis key={key}>{renderInline(token.tokens, key, onInspectTicket)}</Emphasis>;
      case "del":
        return <del key={key}>{renderInline(token.tokens, key, onInspectTicket)}</del>;
      case "codespan": {
        const exactTicket = onInspectTicket
          ? EXACT_TICKET_MENTION_RE.exec(token.text.trim())
          : null;
        if (exactTicket?.[1] && onInspectTicket) {
          const ticketId = exactTicket[1] as TicketId;
          return (
            <button
              key={key}
              type="button"
              className="ev-ticket-mention-pill"
              onClick={() => onInspectTicket(ticketId)}
            >
              @{ticketId}
            </button>
          );
        }
        return <CopyableInlineCode key={key} text={token.text} />;
      }
      case "br":
        return <br key={key} />;
      case "link": {
        const href = safeHref(token.href);
        if (!href) {
          return <Fragment key={key}>{renderInline(token.tokens, key, onInspectTicket)}</Fragment>;
        }
        return (
          <Link key={key} href={href} target="_blank" rel="noreferrer noopener">
            {renderInline(token.tokens, key, onInspectTicket)}
          </Link>
        );
      }
      case "image": {
        const href = safeHref(token.href);
        const label = token.text || token.href;
        return href ? (
          <Link key={key} href={href} target="_blank" rel="noreferrer noopener">
            [{label}]
          </Link>
        ) : (
          `[${label}]`
        );
      }
      case "html":
        return token.text;
      default:
        return token.raw;
    }
  });
}
