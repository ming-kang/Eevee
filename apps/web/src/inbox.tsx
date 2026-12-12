import type { InboxItem } from "@eevee/protocol";
import { ArrowRight, ChevronRight, Inbox as InboxIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { api, useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { questionChoices } from "./inbox-question.ts";
import { Markdown } from "./markdown.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

type QuestionPayload = Extract<InboxItem["payload"], { kind: "question" }>;

function QuestionForm({
  projectId,
  item,
  idPrefix,
}: {
  projectId: string;
  item: InboxItem;
  idPrefix: string;
}) {
  const { t } = useI18n();
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [selections, setSelections] = useState<Record<number, string[]>>({});
  const action = useAction();
  const payload = item.payload as QuestionPayload;
  const questionAnswers = (choices = selections) =>
    payload.items.map((_, index) =>
      [...(choices[index] ?? []), answers[index]?.trim()].filter(Boolean).join(", "),
    );
  const answer = { answers: questionAnswers() };
  const canAnswer = answer.answers.every(Boolean);
  return (
    <form
      className="stack inbox-question-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (canAnswer)
          void action.run(async () => {
            await api.answerInbox(projectId, item.id, answer);
          });
      }}
    >
      {payload.items.map((question, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: answers correspond to question positions in the item.
        <div className="stack" key={`${index}:${question.question}`}>
          <Markdown source={question.question} />
          {question.options && (
            <fieldset
              className="inbox-options"
              disabled={action.busy}
              aria-label={t(
                question.multiSelect ? "Choose one or more options" : "Choose an option",
              )}
            >
              {questionChoices(question).map((choice, optionIndex) => {
                const { label, description, preview, recommended } = choice;
                const id = `${idPrefix}-question-${index}-option-${optionIndex}`;
                const selected = selections[index]?.includes(label) ?? false;
                return (
                  <div className="inbox-option" key={id}>
                    <label htmlFor={id}>
                      <input
                        id={id}
                        name={`${idPrefix}-question-${index}`}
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
                        {recommended && (
                          <span className="inbox-recommended">{t("Recommended")}</span>
                        )}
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
            id={`${idPrefix}-answer-${index}`}
            name={`inboxAnswer-${index}`}
            aria-label={t("Answer {count}", { count: index + 1 })}
            placeholder={t(question.options?.length ? "Other…" : "Answer")}
            value={answers[index] ?? ""}
            disabled={action.busy}
            onChange={(event) => setAnswers({ ...answers, [index]: event.target.value })}
          />
        </div>
      ))}
      <ErrorLine message={action.error} />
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
        <button type="submit" className="primary" disabled={!canAnswer || action.busy}>
          {t("Answer")}
        </button>
      </div>
    </form>
  );
}

export function InboxQuestionDock({
  projectId,
  item,
  moreCount,
  openInbox,
}: {
  projectId: string;
  item: InboxItem;
  moreCount: number;
  openInbox: () => void;
}) {
  const { t } = useI18n();
  return (
    <section className="inbox-dock" aria-label={t("Inbox")}>
      <header className="inbox-dock-header">
        <span className="inbox-dock-kicker">
          <span className="attention-dot" aria-hidden="true" />
          {t("Router asked a question")}
        </span>
        {moreCount > 0 && (
          <button type="button" className="inbox-dock-more" onClick={openInbox}>
            {t("{count} more in Inbox", { count: moreCount })} <ArrowRight />
          </button>
        )}
      </header>
      <QuestionForm projectId={projectId} item={item} idPrefix={`dock-${item.id}`} />
    </section>
  );
}

function Item({ projectId, item }: { projectId: string; item: InboxItem }) {
  const { t } = useI18n();
  const [response, setResponse] = useState("");
  const action = useAction();
  const { payload } = item;
  const pending = item.status === "pending";
  const canAnswer = payload.kind === "review" && response.trim();
  const header = (
    <header className="flex items-center justify-between">
      <h2>
        {t(item.kind === "question" ? "Question" : item.kind === "review" ? "Review" : "Failure")}
      </h2>
      {!pending && (
        <span className="status">{t(item.status === "answered" ? "Answered" : "Dismissed")}</span>
      )}
    </header>
  );
  if (payload.kind === "question") {
    return (
      <div className="inbox-card stack">
        {header}
        {pending ? (
          <QuestionForm projectId={projectId} item={item} idPrefix={item.id} />
        ) : (
          <dl className="inbox-answers">
            {payload.items.map((question, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: answers correspond to question positions in the item.
              <div key={`${index}:${question.question}`}>
                <dt>
                  <Markdown source={question.question} />
                </dt>
                <dd>{payload.answers?.[index] || "—"}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    );
  }
  return (
    <form
      className="inbox-card stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending && canAnswer)
          void action.run(async () => {
            await api.answerInbox(projectId, item.id, { response: response.trim() });
          });
      }}
    >
      {header}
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
      <div className="scroll inset">
        <div className="inbox-list stack">
          {!pending.length && <Empty>{t("Inbox is clear.")}</Empty>}
          {pending.map((item) => (
            <Item key={item.id} projectId={projectId} item={item} />
          ))}
          {resolved.length > 0 && (
            <details className="inbox-resolved stack">
              <summary>
                <ChevronRight aria-hidden="true" />
                {t("Resolved ({count})", { count: resolved.length })}
              </summary>
              {resolved.map((item) => (
                <Item key={item.id} projectId={projectId} item={item} />
              ))}
            </details>
          )}
        </div>
      </div>
    </section>
  );
}
