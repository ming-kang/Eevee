import type { InboxItem } from "@eevee/protocol";
import { ArrowUpRight, ChevronLeft, ChevronRight, MoreHorizontal } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { inboxSubject } from "./inbox-index.ts";
import {
  answersComplete,
  clearInboxDraft,
  type InboxDecisionDraft,
  questionAnswers,
  questionChoices,
  readInboxDraft,
  restoreQuestionSelections,
  writeInboxDraft,
} from "./inbox-question.ts";
import { InboxFailureDetails } from "./inbox-reply-notice.tsx";
import { Markdown } from "./markdown.tsx";
import type { TranscriptTarget } from "./transcript-targets.ts";
import { ErrorLine } from "./ui.tsx";

function replaceAt<T>(values: readonly T[], index: number, value: T) {
  const next = [...values];
  next[index] = value;
  return next;
}

function openDraft(draft: InboxDecisionDraft, target: TranscriptTarget) {
  return { ...draft, collapsed: false, questionIndex: target.questionIndex ?? draft.questionIndex };
}

function useDecisionDraft(
  projectId: string,
  item: InboxItem,
  reveal?: TranscriptTarget,
  match?: TranscriptTarget,
) {
  const [saved, save] = useState(() => {
    const restored = readInboxDraft(projectId, item.id);
    return {
      ...restored,
      selections: restoreQuestionSelections(
        item.payload.kind === "question" ? item.payload.items : [],
        restored.selections,
      ),
    };
  });
  const [editedMatch, setEditedMatch] = useState<TranscriptTarget>();
  const draft = match && match !== editedMatch ? openDraft(saved, match) : saved;

  useEffect(() => {
    writeInboxDraft(projectId, item.id, saved);
  }, [projectId, item.id, saved]);

  useLayoutEffect(() => {
    if (!reveal) return;
    setEditedMatch(match);
    save((current) => openDraft(current, reveal));
  }, [reveal, match]);

  function setDraft(change: (current: InboxDecisionDraft) => InboxDecisionDraft) {
    setEditedMatch(match);
    save(change(draft));
  }

  return { draft, setDraft };
}

export function InboxDecision({
  projectId,
  item,
  reveal,
  match,
  openTicket,
}: {
  projectId: string;
  item: InboxItem;
  reveal?: TranscriptTarget;
  match?: TranscriptTarget;
  openTicket?: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const id = useId();
  const { draft, setDraft } = useDecisionDraft(projectId, item, reveal, match);
  const [done, setDone] = useState(false);
  const requestActive = useRef(false);
  const completed = useRef(false);
  const unavailable = action.busy || done;
  const questions = item.payload.kind === "question" ? item.payload.items : [];
  const questionIndex = questions.length ? Math.min(draft.questionIndex, questions.length - 1) : 0;
  const question = questions[questionIndex];
  const choices = question ? questionChoices(question) : [];
  const answers = questionAnswers(questions, draft.selections, draft.notes);

  async function run(request: () => Promise<unknown>) {
    if (requestActive.current || completed.current) return;
    requestActive.current = true;
    try {
      await action.run(async () => {
        await request();
        completed.current = true;
        setDone(true);
        clearInboxDraft(projectId, item.id);
      });
    } finally {
      requestActive.current = false;
    }
  }

  function choose(value: string) {
    setDraft((current) => {
      const before = current.selections[questionIndex] ?? [];
      const selected =
        question?.multiSelect && before.includes(value)
          ? before.filter((choice) => choice !== value)
          : question?.multiSelect
            ? [...before, value]
            : [value];
      return {
        ...current,
        selections: replaceAt(current.selections, questionIndex, selected),
      };
    });
  }

  const heading =
    item.kind === "failure"
      ? t("Needs attention")
      : item.kind === "review"
        ? t("Review requested")
        : t("Waiting for you");
  const waiting = (
    <span className="decision-waiting">
      {heading}
      {questions.length > 1 && (
        <span className="decision-progress">
          {questionIndex + 1} / {questions.length}
        </span>
      )}
    </span>
  );

  const ticket = openTicket && (
    <button type="button" className="decision-ticket" onClick={openTicket}>
      {t("Ticket")} <ArrowUpRight aria-hidden="true" />
    </button>
  );

  const overflow = (
    <details className="decision-overflow">
      <summary aria-label={t("More actions")} aria-disabled={unavailable} title={t("More actions")}>
        <MoreHorizontal aria-hidden="true" />
      </summary>
      <div className="decision-menu">
        <button
          type="button"
          className="decision-dismiss"
          disabled={unavailable}
          onClick={(event) => {
            event.currentTarget.closest("details")?.removeAttribute("open");
            void run(() => api.dismissInbox(projectId, item.id));
          }}
        >
          {t("Dismiss")}
        </button>
      </div>
    </details>
  );

  const later = (
    <button
      type="button"
      className="decision-later"
      disabled={unavailable}
      onClick={() => setDraft((current) => ({ ...current, collapsed: true }))}
    >
      {t("Handle later")}
    </button>
  );

  return (
    <section
      className="decision-root"
      data-kind={item.kind}
      data-collapsed={draft.collapsed || undefined}
      aria-label={heading}
    >
      <header className="decision-head">
        {waiting}
        {ticket}
        {overflow}
      </header>
      <ErrorLine message={action.error} />
      {draft.collapsed ? (
        <div className="decision-collapsed">
          <p className="decision-folded-subject">{inboxSubject(item)}</p>
          <button
            type="button"
            className="decision-resume"
            disabled={unavailable}
            onClick={() => setDraft((current) => ({ ...current, collapsed: false }))}
          >
            {t(item.kind === "question" ? "Resume" : "Continue")}
          </button>
        </div>
      ) : (
        <>
          {item.payload.kind === "question" && question && (
            <div className="decision-body">
              <div className="decision-prompt" data-question-index={questionIndex}>
                <Markdown source={question.question} />
              </div>
              {choices.length ? (
                <>
                  <fieldset
                    className="decision-options"
                    disabled={unavailable}
                    aria-label={t(
                      question.multiSelect ? "Choose one or more options" : "Choose an option",
                    )}
                  >
                    {choices.map((choice, optionIndex) => {
                      const optionId = `${id}-${questionIndex}-${optionIndex}`;
                      const selected =
                        draft.selections[questionIndex]?.includes(choice.value) ?? false;
                      return (
                        // biome-ignore lint/suspicious/noArrayIndexKey: choices belong to stable question positions.
                        <div className="decision-option" key={`${questionIndex}:${optionIndex}`}>
                          <label className="decision-choice" htmlFor={optionId}>
                            <input
                              id={optionId}
                              name={`${id}-question-${questionIndex}`}
                              type={question.multiSelect ? "checkbox" : "radio"}
                              checked={selected}
                              onChange={() => choose(choice.value)}
                            />
                            <span className="decision-choice-text">
                              <span className="decision-option-label">
                                {choice.label}
                                {choice.recommended && (
                                  <span className="decision-recommended">{t("Recommended")}</span>
                                )}
                              </span>
                              {selected && choice.description && (
                                <small className="decision-description">{choice.description}</small>
                              )}
                            </span>
                          </label>
                          {choice.preview && (
                            <details className="decision-preview">
                              <summary>{t("Preview")}</summary>
                              <Markdown source={choice.preview} />
                            </details>
                          )}
                        </div>
                      );
                    })}
                  </fieldset>
                  <input
                    className="decision-note"
                    type="text"
                    aria-label={t("Additional note…")}
                    placeholder={t("Additional note…")}
                    value={draft.notes[questionIndex] ?? ""}
                    disabled={unavailable}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        notes: replaceAt(current.notes, questionIndex, event.target.value),
                      }))
                    }
                  />
                </>
              ) : (
                <textarea
                  className="decision-free-text"
                  aria-label={t("Answer {count}", { count: questionIndex + 1 })}
                  placeholder={t("Answer")}
                  rows={3}
                  value={draft.notes[questionIndex] ?? ""}
                  disabled={unavailable}
                  onChange={(event) =>
                    setDraft((current) => ({
                      ...current,
                      notes: replaceAt(current.notes, questionIndex, event.target.value),
                    }))
                  }
                />
              )}
              <div className="decision-footer">
                {later}
                <div className="decision-nav">
                  {questions.length > 1 && (
                    <button
                      type="button"
                      className="button"
                      disabled={unavailable || questionIndex === 0}
                      onClick={() =>
                        setDraft((current) => ({
                          ...current,
                          questionIndex: Math.max(0, questionIndex - 1),
                        }))
                      }
                    >
                      <ChevronLeft aria-hidden="true" /> {t("Previous question")}
                    </button>
                  )}
                  {questionIndex < questions.length - 1 ? (
                    <button
                      type="button"
                      className="button"
                      disabled={unavailable || !answers[questionIndex]?.trim()}
                      onClick={() =>
                        setDraft((current) => ({
                          ...current,
                          questionIndex: Math.min(questions.length - 1, questionIndex + 1),
                        }))
                      }
                    >
                      {t("Next question")} <ChevronRight aria-hidden="true" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="primary"
                      disabled={unavailable || !answersComplete(answers)}
                      onClick={() =>
                        void run(() => api.answerInbox(projectId, item.id, { answers }))
                      }
                    >
                      {t("Submit answers")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
          {item.payload.kind === "review" && (
            <div className="decision-body">
              <div className="decision-review">
                <Markdown source={item.payload.summary} />
              </div>
              <textarea
                className="decision-reply"
                aria-label={t("Reply to review")}
                placeholder={t("Response")}
                rows={3}
                value={draft.response}
                disabled={unavailable}
                onChange={(event) =>
                  setDraft((current) => ({ ...current, response: event.target.value }))
                }
              />
              <div className="decision-footer">
                {later}
                <button
                  type="button"
                  className="primary"
                  disabled={unavailable || !draft.response.trim()}
                  onClick={() =>
                    void run(() =>
                      api.answerInbox(projectId, item.id, { response: draft.response.trim() }),
                    )
                  }
                >
                  {t("Reply to review")}
                </button>
              </div>
            </div>
          )}
          {item.payload.kind === "failure" && (
            <div className="decision-body">
              <div className="decision-failure">
                <Markdown source={item.payload.message} />
              </div>
              <InboxFailureDetails detail={item.payload.detail} />
              <div className="decision-footer">
                {later}
                <button
                  type="button"
                  className="primary"
                  disabled={unavailable}
                  onClick={() =>
                    void run(() =>
                      api.answerInbox(projectId, item.id, { response: t("Acknowledge") }),
                    )
                  }
                >
                  {t("Acknowledge")}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
