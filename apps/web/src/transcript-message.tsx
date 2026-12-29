import type { BackgroundTaskId } from "@eevee/protocol";
import { Reply } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { SentAnnotations } from "./annotations.tsx";
import type { GenuiMessage } from "./genui/access.ts";
import { replyText } from "./genui/readable.ts";
import { useReadReply } from "./genui/use-read-reply.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { MessageReferences } from "./message-files.tsx";
import { MessageImages } from "./message-images.tsx";
import { userMessageText } from "./message-references.ts";
import {
  type DisplayAnchor,
  type MessageFocus,
  parseQuoteAnchor,
  type Quote,
  splitLeadingQuote,
} from "./quote.ts";
import { QuoteAnchorLabel } from "./selection-quote.tsx";
import { TaskNotice } from "./task-notice.tsx";
import { formatMessageTime, messageSpeaker, type Prose } from "./transcript.ts";
import { RunError, Thoughts } from "./transcript-awareness.tsx";
import { entryIdFromKey } from "./transcript-history.ts";
import { replyThoughtKey, type TranscriptTarget } from "./transcript-targets.ts";
import {
  AssistantChatMeta,
  AssistantFooter,
  MessageActions,
  MessageOrigin,
} from "./transcript-work.tsx";
import { isWorkerDelegation } from "./work-summary.ts";

export type RetryAction = { run: () => void; busy: boolean };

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
  messageKey,
  mode,
  match,
  matchThought,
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
  observedSpeed,
  continueReply,
  ...prose
}: Omit<Prose, "key"> & {
  messageKey: string;
  mode: "chat" | "log";
  match: boolean;
  matchThought?: boolean;
  grouped?: boolean;
  groupedNext?: boolean;
  flashing?: boolean;
  quoteTarget?: TranscriptTarget;
  onJumpQuote?: (target: TranscriptTarget) => void;
  onOpenTask?: (taskId: BackgroundTaskId) => void;
  quote?: Quote;
  markMessage?: (entryId: number) => void;
  source: (key: string) => MessageFocus | undefined;
  openQuoteAnchor?: (anchor: DisplayAnchor) => void;
  observedSpeed?: number;
  continueReply?: () => void;
}) {
  const { t } = useI18n();
  const item = { ...prose, key: messageKey };
  const { markEntryId } = item;
  const mark = markMessage && markEntryId ? () => markMessage(markEntryId) : undefined;
  const quote = onQuote && ((text: string) => onQuote(text, source(item.key)));
  const chat = mode === "chat";
  const read = useReadReply(chat);
  const reply = useMemo<GenuiMessage>(
    () => ({
      key: item.key,
      at: item.at,
      end: item.end,
      quote: onQuote && ((text) => onQuote(text, source(item.key))),
    }),
    [item.key, item.at, item.end, onQuote, source],
  );
  const time = chat ? formatMessageTime(item.at) : "";
  const sender = item.from && (
    <span className="notice-from">{item.from === "router" ? "Router" : item.from}</span>
  );
  const delegation = !chat && isWorkerDelegation(item);
  const routerNoticeHead = !chat && item.kind === "notice" && item.from === "router";
  const className = [
    item.kind === "user" ? "message user-message" : item.kind === "notice" ? "notice" : "message",
    delegation ? "worker-delegation" : "",
    item.task ? "notice-task" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const assistant = item.kind === "assistant" && !item.streaming;
  const hasReply = assistant && !!item.text.trim();
  const showActions = chat && hasReply;
  const showMeta = hasReply && !item.interim;
  const speaker = chat ? messageSpeaker(item) : undefined;

  function userContent() {
    const split = item.text ? splitLeadingQuote(item.text) : { body: "" };
    const anchored = split.quote ? parseQuoteAnchor(split.quote) : undefined;
    const copyText = userMessageText(item, t);
    return (
      <>
        {(copyText.trim() || mark || time) && (
          <MessageActions text={copyText} quote={quote} mark={mark} time={time} />
        )}
        {item.images && <MessageImages images={item.images} />}
        {item.annotations && <SentAnnotations items={item.annotations} open={openQuoteAnchor} />}
        {item.text && (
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
      title={time && item.kind !== "user" && !showActions ? time : undefined}
    >
      {speaker && <h2 className="sr-only" aria-label={t(speaker)} />}
      {item.kind === "user" ? (
        userContent()
      ) : item.kind === "error" ? (
        <RunError detail={item.text} attempts={item.attempts} />
      ) : (
        <>
          {routerNoticeHead ? (
            <header className="notice-header worker-delegation-head">
              <span>{delegation ? t("Router's delegation") : "Router"}</span>
              {time && <span className="worker-delegation-time tabular-nums">{time}</span>}
            </header>
          ) : sender && item.kind === "notice" && chat ? (
            <header className="notice-header">{sender}</header>
          ) : (
            sender
          )}
          {item.kind === "assistant" && item.sources && <MessageOrigin sources={item.sources} />}
          {item.thinking && (
            <div
              data-transcript-key={replyThoughtKey(item.key)}
              data-reading-key={item.key}
              data-match={matchThought || undefined}
            >
              <Thoughts text={item.thinking} active={item.thinkingActive} reveal={matchThought} />
            </div>
          )}
          {item.task ? (
            <TaskNotice task={item.task} open={onOpenTask} />
          ) : (
            item.text && (
              <Markdown
                source={item.text}
                streaming={item.streaming}
                genui={chat && item.kind === "assistant" ? "full" : "none"}
                message={reply}
                routerSource={
                  chat && item.kind === "assistant"
                    ? item.streaming
                      ? item.generation
                      : entryIdFromKey(item.key)
                    : undefined
                }
              />
            )
          )}
        </>
      )}
      {!!item.references?.length && <MessageReferences references={item.references} />}
      {item.completion && (
        <p className="message-completion" data-completion={item.completion}>
          {t(
            item.completion === "length"
              ? "Response truncated (reached output length limit)"
              : item.completion === "aborted"
                ? "Stopped"
                : "Model returned an empty response.",
          )}
          {(item.completion === "length" || item.completion === "aborted") && continueReply && (
            <button type="button" className="button" onClick={continueReply}>
              {t("Continue writing")}
            </button>
          )}
        </p>
      )}
      {showActions && (
        <footer className="message-meta">
          <MessageActions
            text={replyText(read, item)}
            quote={quote}
            mark={mark}
            time={showMeta ? undefined : time}
          />
          {showMeta && (
            <AssistantChatMeta
              time={time}
              model={item.model}
              durationMs={item.durationMs}
              speed={observedSpeed ?? item.speed}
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
          speed={observedSpeed ?? item.speed}
          tokens={item.tokens}
          quote={quote}
        />
      )}
    </div>
  );
});
