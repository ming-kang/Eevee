import { ArrowRight, Check, ChevronRight, Minus } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useI18n } from "./i18n.tsx";
import type { InboxNotice } from "./inbox-notice.ts";
import { Markdown } from "./markdown.tsx";

export function InboxReplyNotice({
  notice,
  reveal,
  openTicket,
}: {
  notice: InboxNotice;
  reveal?: object | boolean;
  openTicket?: () => void;
}) {
  const { t } = useI18n();
  const details = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (reveal && details.current) details.current.open = true;
  }, [reveal]);
  const dismissed = notice.status === "dismissed";
  const title = dismissed
    ? t("Dismissed")
    : notice.kind === "question"
      ? t("Answered")
      : notice.kind === "failure"
        ? t("Acknowledged")
        : t("You replied");
  const summary = dismissed
    ? notice.subject
    : notice.kind === "question"
      ? notice.pairs.map(({ answer }) => answer).join(" · ")
      : notice.response;
  if (dismissed && !summary)
    return <span className="status">{t("You dismissed an Inbox item")}</span>;
  return (
    <details className="inbox-reply" ref={details}>
      <summary>
        {dismissed ? <Minus /> : <Check />}
        {title}
        {summary && <span className="truncate">· {summary}</span>}
        <ChevronRight />
      </summary>
      {dismissed ? (
        <Markdown source={notice.subject ?? ""} />
      ) : notice.kind === "question" ? (
        <dl className="inbox-answers">
          {notice.pairs.map(({ question, answer }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: answers correspond to question positions in the item.
            <div key={`${index}:${question}`}>
              <dt>
                <Markdown source={question} />
              </dt>
              <dd>{answer || "—"}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <>
          <Markdown source={notice.subject} />
          {notice.response && <Markdown source={notice.response} />}
        </>
      )}
      {openTicket && (
        <button type="button" className="notice-header-action" onClick={openTicket}>
          {t("Open ticket")} <ArrowRight />
        </button>
      )}
    </details>
  );
}
