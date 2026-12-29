import type { BackgroundTaskId } from "@eevee/protocol";
import { Bookmark, Copy, Reply } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { ActionMenu } from "./action-menu.tsx";
import { SentAnnotations } from "./annotations.tsx";
import { copyText } from "./copy-text.ts";
import type { GenuiMessage } from "./genui/access.ts";
import { replyText } from "./genui/readable.ts";
import { useReadReply } from "./genui/use-read-reply.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { MessageReferences } from "./message-files.tsx";
import { messageActions, messageMeta } from "./message-meta.ts";
import { userMessageText } from "./message-references.ts";
import {
  type DisplayAnchor,
  type MessageFocus,
  parseQuoteAnchor,
  type Quote,
  splitLeadingQuote,
} from "./quote.ts";
import { QuoteAnchorLabel } from "./selection-quote.tsx";
import { TaskNotice, TaskResultGroup } from "./task-notice.tsx";
import { formatMessageTime, messageSpeaker, type Prose } from "./transcript.ts";
import { RunError, Thoughts } from "./transcript-awareness.tsx";
import { entryIdFromKey } from "./transcript-history.ts";
import { replyThoughtKey, type TranscriptTarget } from "./transcript-targets.ts";
import { MessageOrigin } from "./transcript-work.tsx";
import { isWorkerDelegation } from "./work-summary.ts";
import { workerSpeaker } from "./worker-exchange.ts";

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

const actionIcons = { Copy, Reply, "Mark message": Bookmark };

function MessageMeta({
  meta,
  text,
  quote,
  mark,
}: {
  meta: NonNullable<ReturnType<typeof messageMeta>>;
  text: string;
  quote?: (text: string) => void;
  mark?: () => void;
}) {
  const { t } = useI18n();
  const { speaker, time, details } = meta;
  const actions = messageActions(text, (value) => void copyText(value, "Copied"), quote, mark);
  return (
    <footer className="message-meta" data-find-skip>
      {time && <span>{time}</span>}
      {!!actions.length && (
        <ActionMenu
          label={t("Actions for {name}", { name: `${t(speaker)} ${time}`.trim() })}
          align={speaker === "You" ? "end" : "start"}
          groups={[
            actions.map((action) => {
              const Icon = actionIcons[action.label];
              return { ...action, icon: <Icon /> };
            }),
          ]}
          footer={details && <div className="message-stats">{details}</div>}
        />
      )}
    </footer>
  );
}

export const Message = memo(function Message({
  messageKey,
  mode,
  match,
  matchThought,
  taskMatchKey,
  taskReveal,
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
  mode: "chat" | "worker";
  match: boolean;
  matchThought?: boolean;
  taskMatchKey?: string;
  taskReveal?: TranscriptTarget;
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
  const { t, locale } = useI18n();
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
  const time = formatMessageTime(item.at);
  const sender = item.from && (
    <span className="notice-from">{item.from === "router" ? "Router" : item.from}</span>
  );
  const bubble = chat ? undefined : workerSpeaker(item);
  const workerClass = bubble ? "message worker-bubble" : "notice worker-event";
  const chatClass =
    item.kind === "user" ? "message user-message" : item.kind === "notice" ? "notice" : "message";
  const className = `${chat ? chatClass : workerClass}${item.task ? " notice-task" : ""}`;
  const meta = chat && messageMeta(item, { groupedNext, observedSpeed, locale, t });
  const speaker = chat ? messageSpeaker(item) : undefined;

  function userContent() {
    const text = item.displayText ?? item.text;
    const split = text ? splitLeadingQuote(text) : { body: "" };
    const anchored = split.quote ? parseQuoteAnchor(split.quote) : undefined;
    return (
      <div className="user-bubble">
        {item.annotations && <SentAnnotations items={item.annotations} open={openQuoteAnchor} />}
        {text && (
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
        {(!!item.pastes?.length || !!item.references?.length || !!item.images?.length) && (
          <MessageReferences item={item} />
        )}
      </div>
    );
  }

  return (
    <div
      className={className}
      data-transcript-key={item.taskResults ? undefined : item.key}
      data-reading-key={item.taskResults ? item.key : undefined}
      data-speaker={bubble}
      data-streaming={item.streaming || undefined}
      tabIndex={-1}
      data-match={match || undefined}
      data-grouped={grouped || undefined}
      data-grouped-next={groupedNext || undefined}
      data-flash={flashing || undefined}
      title={time && !speaker && !bubble ? time : undefined}
    >
      {speaker && <h2 className="sr-only" aria-label={t(speaker)} />}
      {bubble && (
        <header className="worker-bubble-header" data-find-skip>
          <h2>{t(isWorkerDelegation(item) ? "Router's delegation" : bubble)}</h2>
          <span className="tabular-nums">{time}</span>
          <ActionMenu
            label={t("Actions for {name}", { name: `${t(bubble)} ${time}` })}
            groups={[
              [
                {
                  label: "Reply",
                  icon: <Reply />,
                  run: () => quote?.(item.text),
                  disabled: !quote,
                },
                { label: "Copy", icon: <Copy />, run: () => void copyText(item.text, "Copied") },
              ],
            ]}
          />
        </header>
      )}
      {bubble === "Router" ? (
        <SentText text={item.text} reveal={match || !!flashing} />
      ) : chat && item.kind === "user" ? (
        userContent()
      ) : item.kind === "error" ? (
        <RunError detail={item.text} attempts={item.attempts} />
      ) : (
        <>
          {sender && item.kind === "notice" && chat ? (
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
          {item.taskResults ? (
            <TaskResultGroup
              items={item.taskResults}
              openTask={onOpenTask}
              matchKey={taskMatchKey}
              reveal={taskReveal}
            />
          ) : item.task ? (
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
      {(!chat || item.kind !== "user") && (!!item.references?.length || !!item.images?.length) && (
        <MessageReferences item={item} />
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
          {(item.completion === "length" || item.completion === "aborted") && continueReply && (
            <button type="button" className="button" onClick={continueReply}>
              {t("Continue writing")}
            </button>
          )}
        </p>
      )}
      {meta && (
        <MessageMeta
          meta={meta}
          text={item.kind === "user" ? userMessageText(item, t) : replyText(read, item)}
          quote={quote}
          mark={mark}
        />
      )}
    </div>
  );
});
