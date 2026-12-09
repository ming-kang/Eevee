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
  const [selections, setSelections] = useState<Record<number, string[]>>({});
  const [response, setResponse] = useState("");
  const action = useAction();
  const { payload } = item;
  const pending = item.status === "pending";
  const questionAnswers = (choices = selections) =>
    payload.kind === "question"
      ? payload.items.map((_, index) =>
          [...(choices[index] ?? []), answers[index]?.trim()].filter(Boolean).join(", "),
        )
      : [];
  const answer =
    payload.kind === "question" ? { answers: questionAnswers() } : { response: response.trim() };
  const canAnswer =
    payload.kind === "question"
      ? (answer.answers?.every(Boolean) ?? false)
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
        <h2>
          {t(item.kind === "question" ? "Question" : item.kind === "review" ? "Review" : "Failure")}
        </h2>
        {!pending && (
          <span className="status">{t(item.status === "answered" ? "Answered" : "Dismissed")}</span>
        )}
      </header>
      {payload.kind === "question" &&
        payload.items.map((question, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: answers correspond to question positions in the item.
          <div className="stack" key={`${index}:${question.question}`}>
            <Markdown source={question.question} />
            {pending ? (
              <>
                {question.options && (
                  <fieldset
                    className="inbox-options"
                    disabled={action.busy}
                    aria-label={t(
                      question.multiSelect ? "Choose one or more options" : "Choose an option",
                    )}
                  >
                    {question.options.map((option, optionIndex) => {
                      const { label, description, preview } =
                        typeof option === "string" ? { label: option } : option;
                      const id = `${item.id}-question-${index}-option-${optionIndex}`;
                      const selected = selections[index]?.includes(label) ?? false;
                      return (
                        <div className="inbox-option" key={id}>
                          <label htmlFor={id}>
                            <input
                              id={id}
                              name={`${item.id}-question-${index}`}
                              type={question.multiSelect ? "checkbox" : "radio"}
                              checked={selected}
                              onChange={() => {
                                if (!question.multiSelect) {
                                  const choices = { ...selections, [index]: [label] };
                                  setSelections(choices);
                                  const next = questionAnswers(choices);
                                  if (
                                    payload.items.every((item) => !item.multiSelect) &&
                                    !Object.values(answers).some((note) => note.trim()) &&
                                    next.every(Boolean) &&
                                    !action.busy
                                  )
                                    void action.run(async () => {
                                      await api.answerInbox(projectId, item.id, { answers: next });
                                    });
                                  return;
                                }
                                setSelections((current) => {
                                  const before = current[index] ?? [];
                                  return {
                                    ...current,
                                    [index]: before.includes(label)
                                      ? before.filter((choice) => choice !== label)
                                      : [...before, label],
                                  };
                                });
                              }}
                            />
                            <span>
                              {label}
                              {description && <small>{description}</small>}
                            </span>
                          </label>
                          {preview && (
                            <details open={selected}>
                              <summary>{t("Preview")}</summary>
                              <Markdown source={preview} />
                            </details>
                          )}
                        </div>
                      );
                    })}
                  </fieldset>
                )}
                <input
                  id={`${item.id}-answer-${index}`}
                  name={`inboxAnswer-${index}`}
                  aria-label={t("Answer {count}", { count: index + 1 })}
                  placeholder={t("Answer")}
                  value={answers[index] ?? ""}
                  disabled={action.busy}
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
              id={`${item.id}-review-response`}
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
  connectionError,
  start,
  end,
}: {
  projectId: string;
  items: InboxItem[];
  connectionError?: string;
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
      <ErrorLine message={connectionError} />
      <div className="scroll inset stack">
        {!pending.length && <Empty>{t("Inbox is clear.")}</Empty>}
        {pending.map((item) => (
          <Item key={item.id} projectId={projectId} item={item} />
        ))}
        {resolved.length > 0 && (
          <details className="stack">
            <summary>{t("Resolved ({count})", { count: resolved.length })}</summary>
            {resolved.map((item) => (
              <Item key={item.id} projectId={projectId} item={item} />
            ))}
          </details>
        )}
      </div>
    </section>
  );
}
