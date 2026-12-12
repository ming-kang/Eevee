import { Inbox } from "lucide-react";
import { useI18n } from "./i18n.tsx";
import type { InboxNotice } from "./inbox-notice.ts";
import { Markdown } from "./markdown.tsx";

export function InboxReplyNotice({ notice }: { notice: InboxNotice }) {
  const { t } = useI18n();
  const title =
    notice.status === "dismissed"
      ? t("You dismissed an Inbox item")
      : notice.kind === "question"
        ? t("You answered")
        : t("You replied");
  return (
    <div className="inbox-reply">
      <header className="inbox-reply-head">
        <Inbox aria-hidden="true" />
        {title}
      </header>
      {notice.status === "answered" &&
        (notice.kind === "question" ? (
          <dl className="inbox-answers">
            {notice.pairs.map(({ question, answer }, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: answers keep the order of the questions.
              <div key={`${index}:${question}`}>
                <dt>{question}</dt>
                <dd>{answer || "—"}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <>
            <p className="inbox-reply-subject">{notice.subject}</p>
            {notice.response && <Markdown source={notice.response} />}
          </>
        ))}
    </div>
  );
}
