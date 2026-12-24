import type { BackgroundTaskId } from "@eevee/protocol";
import { ArrowRight, KanbanSquare, Reply } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { ticketAddress } from "./address.ts";
import { SentAnnotations } from "./annotations.tsx";
import type { GenuiMessage } from "./genui/access.ts";
import { replyText } from "./genui/readable.ts";
import { useReadReply } from "./genui/use-read-reply.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { MessageImages } from "./message-images.tsx";
import { userReferenceKey } from "./message-references.ts";
import { PlaceLink } from "./place-link.tsx";
import {
  type MessageFocus,
  parseQuoteAnchor,
  type Quote,
  type QuoteAnchor,
  splitLeadingQuote,
} from "./quote.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { QuoteAnchorLabel } from "./selection-quote.tsx";
import { TaskNotice } from "./task-notice.tsx";
import {
  formatMessageTime,
  messageSpeaker,
  type Prose,
  type ReplacedTurn,
  type TicketSource,
} from "./transcript.ts";
import { RunError, Thoughts } from "./transcript-awareness.tsx";
import { entryIdFromKey } from "./transcript-history.ts";
import type { TranscriptTarget } from "./transcript-targets.ts";
import { AssistantChatMeta, AssistantFooter, MessageActions } from "./transcript-work.tsx";

export type RetryAction = { run: () => void; busy: boolean };

const SHOWN_SOURCES = 2;

function MessageOrigin({ sources }: { sources: readonly TicketSource[] }) {
  const { t } = useI18n();
  const rich = useRichMarkdown();
  if (!rich) return null;
  const titled = sources.map(({ ticketId, title }) => ({
    ticketId,
    title: rich.tickets.get(ticketId)?.title ?? title ?? ticketId,
  }));
  const rest = titled.slice(SHOWN_SOURCES);
  return (
    <div className="message-origin">
      <KanbanSquare role="img" aria-label={t("From ticket")} />
      {titled.slice(0, SHOWN_SOURCES).map(({ ticketId, title }) => (
        <PlaceLink
          key={ticketId}
          href={ticketAddress(rich.projectId, { id: ticketId })}
          title={title}
          open={() => rich.openBoardRef({ kind: "ticket", ticketId, selection: { id: ticketId } })}
        >
          {title}
        </PlaceLink>
      ))}
      {rest.length > 0 && (
        <span title={rest.map(({ title }) => title).join("\n")}>+{rest.length}</span>
      )}
    </div>
  );
}

const FOLDED_LINES = 8;
const FOLDED_CHARACTERS = 480;

function SentText({ text, reveal }: { text: string; reveal: boolean }) {
  const { t } = useI18n();
  const [chosen, choose] = useState(false);
  const long = text.length > FOLDED_CHARACTERS || text.split("\n").length > FOLDED_LINES + 1;
  if (reveal && long && !chosen) choose(true);
  const open = !long || chosen || reveal;
  return (
    <>
      <p className="sent-text" data-folded={!open || undefined}>
        {text}
      </p>
      {long && (
        <button
          type="button"
          className="sent-text-toggle"
          aria-expanded={open}
          onClick={() => choose(!open)}
        >
          {t(open ? "Collapse" : "Show all")}
        </button>
      )}
    </>
  );
}

export const Message = memo(function Message({
  item,
  mode,
  match,
  grouped,
  groupedNext,
  flashing,
  quoteTarget,
  onJumpQuote,
  onOpenTask,
  quote: onQuote,
  markMessage,
  source,
  openQuoteAnchor,
  speed,
  edit,
  retry,
  continueReply,
}: {
  item: Prose;
  mode: "chat" | "log";
  match: boolean;
  grouped?: boolean;
  groupedNext?: boolean;
  flashing?: boolean;
  quoteTarget?: TranscriptTarget;
  onJumpQuote?: (target: TranscriptTarget) => void;
  onOpenTask?: (taskId: BackgroundTaskId) => void;
  quote?: Quote;
  markMessage?: (entryId: number) => void;
  source: (key: string) => MessageFocus | undefined;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  speed?: number;
  edit?: () => void;
  retry?: RetryAction;
  continueReply?: () => void;
}) {
  const { t } = useI18n();
  const { markEntryId } = item;
  const mark = markMessage && markEntryId ? () => markMessage(markEntryId) : undefined;
  const quote = onQuote && ((text: string) => onQuote(text, source(item.key)));
  const chat = mode === "chat";
  const read = useReadReply(chat);
  const reply = useMemo<GenuiMessage>(
    () => ({
      key: item.key,
      at: item.at,
      quote: onQuote && ((text) => onQuote(text, source(item.key))),
    }),
    [item.key, item.at, onQuote, source],
  );
  const time = chat ? formatMessageTime(item.at) : "";
  const sender = item.from && (
    <span className="notice-from">{item.from === "router" ? "Router" : item.from}</span>
  );
  const className =
    item.kind === "user" ? "message user-message" : item.kind === "notice" ? "notice" : "message";
  const assistant = item.kind === "assistant" && !item.streaming;
  const hasReply = assistant && !!item.text.trim();
  const showActions = chat && (hasReply || (assistant && !!retry));
  const showMeta = hasReply && !item.interim;
  const speaker = chat ? messageSpeaker(item) : undefined;

  function userContent() {
    const split = item.text ? splitLeadingQuote(item.text) : { body: "" };
    const anchored = split.quote ? parseQuoteAnchor(split.quote) : undefined;
    const references = item.references ?? [];
    const copyText =
      split.body ||
      item.annotations
        ?.flatMap((annotation) => [annotation.excerpt, annotation.feedback])
        .filter(Boolean)
        .join("\n") ||
      references.map(({ label }) => label).join(", ");
    return (
      <>
        {chat && (copyText.trim() || mark || edit || retry || time) && (
          <MessageActions
            text={copyText}
            quote={quote}
            mark={mark}
            edit={edit}
            retry={retry}
            time={time}
          />
        )}
        {item.images && <MessageImages images={item.images} />}
        {item.annotations && <SentAnnotations items={item.annotations} open={openQuoteAnchor} />}
        {(item.text || references.length > 0) && (
          <>
            {split.quote &&
              (anchored?.anchor ? (
                <blockquote
                  className="user-reply-quote"
                  data-anchored="true"
                  title={anchored.excerpt || undefined}
                >
                  <QuoteAnchorLabel anchor={anchored.anchor} open={openQuoteAnchor} />
                  {anchored.excerpt && <span>{anchored.excerpt}</span>}
                </blockquote>
              ) : chat && quoteTarget && onJumpQuote ? (
                <button
                  type="button"
                  className="user-reply-quote"
                  data-jumpable="true"
                  title={t("Jump to quoted message")}
                  onClick={() => onJumpQuote(quoteTarget)}
                >
                  <Reply aria-hidden="true" />
                  <span>{split.quote}</span>
                </button>
              ) : (
                <blockquote className="user-reply-quote" title={split.quote}>
                  <span>{split.quote}</span>
                </blockquote>
              ))}
            {split.body && <SentText text={split.body} reveal={match || !!flashing} />}
          </>
        )}
      </>
    );
  }

  return (
    <div
      className={className}
      data-transcript-key={item.key}
      tabIndex={-1}
      data-match={match || undefined}
      data-grouped={grouped || undefined}
      data-grouped-next={groupedNext || undefined}
      data-flash={flashing || undefined}
    >
      {speaker && <h2 className="sr-only" aria-label={t(speaker)} />}
      {time && item.kind !== "user" && !showActions && (
        <span className="row-time tabular-nums" aria-hidden="true">
          {time}
        </span>
      )}
      {item.kind === "user" ? (
        userContent()
      ) : item.kind === "error" ? (
        <RunError detail={item.text} />
      ) : (
        <>
          {sender && item.kind === "notice" && chat ? (
            <header className="notice-header">{sender}</header>
          ) : (
            sender
          )}
          {item.kind === "assistant" && item.sources && <MessageOrigin sources={item.sources} />}
          {item.thinking && <Thoughts text={item.thinking} active={item.thinkingActive} />}
          {item.task ? (
            <TaskNotice task={item.task} />
          ) : (
            item.text && (
              <Markdown
                source={item.text}
                streaming={item.streaming}
                genui={chat && item.kind === "assistant" ? "full" : "none"}
                message={reply}
                routerEntryId={
                  chat && item.kind === "assistant" && !item.streaming
                    ? entryIdFromKey(item.key)
                    : undefined
                }
              />
            )
          )}
        </>
      )}
      {!!item.references?.length && (
        <ul className="message-references">
          {item.references.map((reference) => (
            <li key={userReferenceKey(reference)} title={reference.detail}>
              {reference.label}
            </li>
          ))}
        </ul>
      )}
      {item.completion && (
        <p className="message-completion" data-completion={item.completion}>
          {t(
            item.completion === "length"
              ? "Response truncated (reached output length limit)"
              : item.completion === "aborted"
                ? "Stopped"
                : "Model returned an empty response.",
          )}
          {item.completion === "length" && continueReply && (
            <button type="button" className="button" onClick={continueReply}>
              {t("Continue writing")}
            </button>
          )}
        </p>
      )}
      {item.task && onOpenTask && (
        <button
          type="button"
          className="notice-action"
          onClick={() => item.task && onOpenTask(item.task.taskId)}
        >
          {t("Show task")} <ArrowRight />
        </button>
      )}
      {showActions && (
        <footer className="message-meta">
          <MessageActions
            text={replyText(read, item.text)}
            quote={quote}
            mark={mark}
            retry={retry}
            time={time}
          />
          {showMeta && (
            <AssistantChatMeta
              model={item.model}
              durationMs={item.durationMs}
              speed={speed ?? item.speed}
              tokens={item.tokens}
            />
          )}
        </footer>
      )}
      {!chat && showMeta && (
        <AssistantFooter
          text={item.text}
          model={item.model}
          durationMs={item.durationMs}
          speed={speed ?? item.speed}
          tokens={item.tokens}
          quote={quote}
        />
      )}
    </div>
  );
});

export function ReplacedRow({ item }: { item: ReplacedTurn }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="replaced-turn"
      data-transcript-key={item.key}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t("Edited")}</summary>
      {open &&
        item.items.map((row) =>
          row.kind === "user" ? (
            <div key={row.key} className="message user-message">
              {row.images && <MessageImages images={row.images} />}
              {row.annotations && <SentAnnotations items={row.annotations} />}
              {row.text && <SentText text={row.text} reveal={false} />}
              {row.references?.map((reference) => (
                <span key={userReferenceKey(reference)} title={reference.detail}>
                  {reference.label}
                </span>
              ))}
            </div>
          ) : (
            row.kind === "assistant" &&
            row.text && <Markdown key={row.key} source={row.text} genui="static" />
          ),
        )}
    </details>
  );
}
