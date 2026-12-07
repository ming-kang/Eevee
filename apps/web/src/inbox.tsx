import type { InboxItem } from "@eevee/protocol";
import { Inbox as InboxIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { api, useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

function Item({ projectId, item }: { projectId: string; item: InboxItem }) {
  const { t } = useI18n();
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [response, setResponse] = useState("");
  const action = useAction();
  const { payload } = item;
  const pending = item.status === "pending";
  const answer =
    payload.kind === "question"
      ? { answers: payload.items.map((_, index) => answers[index]?.trim() ?? "") }
      : { response: response.trim() };
  const canAnswer =
    payload.kind === "question"
      ? payload.items.every((_, index) => answers[index]?.trim())
      : payload.kind === "review" && response.trim();
  return (
    <form
      className="inbox-card stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending && canAnswer)
          void action.run(async () => {
            await api.answerInbox(projectId, item.id, answer);
          });
      }}
    >
      <header className="flex items-center justify-between">
        <h2 className="capitalize">{item.kind}</h2>
        {!pending && <span className="status">{item.status}</span>}
      </header>
      {payload.kind === "question" &&
        payload.items.map((question, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: answers correspond to question positions in the item.
          <div className="stack" key={`${index}:${question.question}`}>
            <Markdown source={question.question} />
            {pending ? (
              <>
                {question.options && (
                  <div className="flex flex-wrap gap-2">
                    {question.options.map((option) => (
                      <button
                        type="button"
                        className="button"
                        key={option}
                        aria-pressed={answers[index] === option}
                        onClick={() => setAnswers({ ...answers, [index]: option })}
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                )}
                <input
                  name={`inboxAnswer-${index}`}
                  aria-label={t("Answer {count}", { count: index + 1 })}
                  placeholder={t("Answer")}
                  value={answers[index] ?? ""}
                  onChange={(event) => setAnswers({ ...answers, [index]: event.target.value })}
                />
              </>
            ) : (
              payload.answers?.[index] && <Markdown source={payload.answers[index]} />
            )}
          </div>
        ))}
      {payload.kind === "review" && (
        <>
          <Markdown source={payload.summary} />
          {pending ? (
            <textarea
              name="inboxReviewResponse"
              aria-label={t("Response")}
              placeholder={t("Response")}
              rows={3}
              value={response}
              onChange={(event) => setResponse(event.target.value)}
            />
          ) : (
            payload.response && <Markdown source={payload.response} />
          )}
        </>
      )}
      {payload.kind === "failure" && (
        <>
          <Markdown source={payload.message} />
          {payload.detail && <pre className="code-preview">{payload.detail}</pre>}
        </>
      )}
      <ErrorLine message={action.error} />
      {pending && (
        <div className="flex justify-end gap-2">
          <button
            type="button"
            className="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await api.dismissInbox(projectId, item.id);
              })
            }
          >
            {t("Dismiss")}
          </button>
          {payload.kind !== "failure" && (
            <button type="submit" className="primary" disabled={!canAnswer || action.busy}>
              {t("Answer")}
            </button>
          )}
        </div>
      )}
    </form>
  );
}

export function Inbox({
  projectId,
  items,
  start,
  end,
}: {
  projectId: string;
  items: InboxItem[];
  start?: ReactNode;
  end?: ReactNode;
}) {
  const { t } = useI18n();
  const pending = items.filter((item) => item.status === "pending");
  const resolved = items.filter((item) => item.status !== "pending");
  return (
    <section className="pane" aria-label={t("Inbox")}>
      <header className="bar">
        <div className="header-lead">
          {start}
          <h1>
            <InboxIcon /> {t("Inbox")}
          </h1>
        </div>
        {end}
      </header>
      <div className="scroll inset stack">
        {!pending.length && <Empty>{t("Inbox is clear.")}</Empty>}
        {pending.map((item) => (
          <Item key={item.id} projectId={projectId} item={item} />
        ))}
        {resolved.length > 0 && (
          <details className="stack">
            <summary>Resolved ({resolved.length})</summary>
            {resolved.map((item) => (
              <Item key={item.id} projectId={projectId} item={item} />
            ))}
          </details>
        )}
      </div>
    </section>
  );
}
