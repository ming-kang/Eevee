import { ArrowUp, ArrowUpRight, ChevronDown, X } from "lucide-react";
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { createCompositionGuard } from "./composition-guard.ts";
import type { FileThread, ThreadTurn } from "./file-threads.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";

export function AskField({
  label,
  text,
  setText,
  submit,
  submitDraft,
  blocked,
  focus,
}: {
  label: string;
  text: string;
  setText: (text: string) => void;
  submit: (text: string) => void;
  submitDraft?: (text: string) => void;
  blocked?: string;
  focus: boolean;
}) {
  const { t } = useI18n();
  const [guard] = useState(() => createCompositionGuard());
  const field = useRef<HTMLTextAreaElement>(null);
  const wantsFocus = useRef(focus);
  useLayoutEffect(() => {
    if (wantsFocus.current) field.current?.focus({ preventScroll: true });
  }, []);
  const ready = !blocked && !!text.trim();
  return (
    <form
      className="ask-field"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) submit(text.trim());
      }}
    >
      <textarea
        ref={field}
        rows={1}
        name="askRouter"
        aria-label={label}
        placeholder={blocked ?? label}
        value={text}
        onChange={(event) => setText(event.currentTarget.value)}
        onCompositionEnd={() => guard.markCompositionEnd()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (guard.swallowKeyDown(event.key)) {
            event.preventDefault();
            return;
          }
          if (event.key !== "Enter" || event.shiftKey) return;
          event.preventDefault();
          if (event.repeat) return;
          if (submitDraft && (event.ctrlKey || event.metaKey)) submitDraft(text.trim());
          else if (ready) submit(text.trim());
        }}
      />
      <div className="ask-field-actions">
        {submitDraft && (
          <button type="button" className="tab" onClick={() => submitDraft(text.trim())}>
            {t("Add to draft")}
          </button>
        )}
        <button
          type="submit"
          className="primary icon"
          aria-label={t("Ask Router")}
          title={t("Ask Router")}
          disabled={!ready}
        >
          <ArrowUp />
        </button>
      </div>
    </form>
  );
}

const FOLD_HEIGHT = 288;

function Reply({ text, streaming }: { text: string; streaming?: boolean }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(streaming);
  const [long, setLong] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = body.current;
    if (!node || expanded) return;
    const check = () => setLong(node.scrollHeight > FOLD_HEIGHT);
    const observer = new ResizeObserver(check);
    observer.observe(node.firstElementChild ?? node);
    check();
    return () => observer.disconnect();
  }, [expanded]);
  const folded = long && !expanded;
  return (
    <div className="thread-reply" data-folded={folded || undefined}>
      <div ref={body} className="thread-reply-body">
        <Markdown source={text} streaming={streaming} />
      </div>
      {folded && (
        <button type="button" className="tab" onClick={() => setExpanded(true)}>
          <ChevronDown />
          {t("Show full reply")}
        </button>
      )}
    </div>
  );
}

function Turn({
  turn: { question, replies, state, requestId },
  retry,
  discard,
}: {
  turn: ThreadTurn;
  retry: (requestId: string) => void;
  discard: (requestId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <li>
      {question && <p className="thread-question">{question}</p>}
      {replies.map(({ key, text, streaming }) => (
        <Reply key={key === "live" ? `live:${replies.length}` : key} {...{ text, streaming }} />
      ))}
      {state === "failed" && requestId ? (
        <div className="thread-failed" role="alert">
          <span>{t("Couldn’t send this question.")}</span>
          <button type="button" className="tab" onClick={() => retry(requestId)}>
            {t("Retry")}
          </button>
          <button type="button" className="tab" onClick={() => discard(requestId)}>
            {t("Dismiss")}
          </button>
        </div>
      ) : state === "settled" ? (
        !replies.length && <p className="thread-status">{t("No reply here. See the Router.")}</p>
      ) : (
        !replies.at(-1)?.streaming && (
          <p className="thread-status" role="status">
            <span className="ev-dot" aria-hidden="true" />
            {t(
              state === "sending"
                ? "Sending…"
                : state === "queued"
                  ? "Queued until the Router finishes its current turn"
                  : "Router is working",
            )}
          </p>
        )
      )}
    </li>
  );
}

export function CardShell({
  label,
  title,
  actions,
  close,
  children,
  style,
}: {
  label: string;
  title: ReactNode;
  actions?: ReactNode;
  close: () => void;
  children: ReactNode;
  style?: CSSProperties | null;
}) {
  const { t } = useI18n();
  return (
    <section
      className="thread-card"
      aria-label={label}
      data-anchored={!!style}
      style={style ?? undefined}
    >
      <header>
        <span className="thread-passage">{title}</span>
        {actions}
        <button
          type="button"
          className="icon"
          aria-label={t("Close")}
          title={t("Close")}
          onClick={close}
        >
          <X />
        </button>
      </header>
      {children}
    </section>
  );
}

export function ThreadTurns({
  thread,
  retry,
  discard,
}: {
  thread: FileThread;
  retry: (requestId: string) => void;
  discard: (requestId: string) => void;
}) {
  const list = useRef<HTMLOListElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    void thread;
    if (pinned.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [thread]);
  return (
    <ol
      ref={list}
      className="thread-turns scroll"
      onScroll={({ currentTarget: node }) => {
        pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
      }}
    >
      {thread.turns.map((turn) => (
        <Turn key={turn.key} turn={turn} retry={retry} discard={discard} />
      ))}
    </ol>
  );
}

export function JumpToRouter({ open }: { open: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="icon"
      aria-label={t("View in Router")}
      title={t("View in Router")}
      onClick={open}
    >
      <ArrowUpRight />
    </button>
  );
}
