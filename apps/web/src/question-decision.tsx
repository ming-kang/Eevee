import type { ProjectId, RouterQuestion } from "@eevee/protocol";
import { ChevronLeft, ChevronRight, KanbanSquare } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { plainText } from "./markdown-text.ts";
import {
  answersComplete,
  clearQuestionDraft,
  type QuestionDraft,
  questionAnswers,
  readQuestionDraft,
  restoreQuestionSelections,
  writeQuestionDraft,
} from "./question-draft.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import type { TranscriptTarget } from "./transcript-targets.ts";
import { ErrorLine } from "./ui.tsx";

const SUBJECT_CHARACTERS = 160;

function replaceAt<T>(values: readonly T[], index: number, value: T) {
  const next = [...values];
  next[index] = value;
  return next;
}

function openDraft(draft: QuestionDraft, target: TranscriptTarget) {
  return {
    ...draft,
    collapsed: false,
    questionIndex: target.questionIndex ?? draft.questionIndex,
  };
}

function questionSubject(item: RouterQuestion) {
  const subject = plainText(item.items[0]?.question ?? "") || "—";
  const characters = Array.from(subject);
  return characters.length <= SUBJECT_CHARACTERS
    ? subject
    : `${characters
        .slice(0, SUBJECT_CHARACTERS - 1)
        .join("")
        .trimEnd()}…`;
}

function useQuestionDraft(
  projectId: ProjectId,
  item: RouterQuestion,
  reveal?: TranscriptTarget,
  match?: TranscriptTarget,
) {
  const [saved, save] = useState(() => {
    const restored = readQuestionDraft(projectId, item.id);
    return {
      ...restored,
      selections: restoreQuestionSelections(item.items, restored.selections),
    };
  });
  const [editedMatch, setEditedMatch] = useState<TranscriptTarget>();
  const draft = match && match !== editedMatch ? openDraft(saved, match) : saved;

  useEffect(() => {
    writeQuestionDraft(projectId, item.id, saved);
  }, [projectId, item.id, saved]);

  useLayoutEffect(() => {
    if (!reveal) return;
    setEditedMatch(match);
    save((current) => openDraft(current, reveal));
  }, [reveal, match]);

  function setDraft(change: (current: QuestionDraft) => QuestionDraft) {
    setEditedMatch(match);
    save(change(draft));
  }

  return { draft, setDraft };
}

export function QuestionDecision({
  projectId,
  item,
  reveal,
  match,
}: {
  projectId: ProjectId;
  item: RouterQuestion;
  reveal?: TranscriptTarget;
  match?: TranscriptTarget;
}) {
  const { t } = useI18n();
  const action = useAction();
  const rich = useRichMarkdown();
  const ticket = item.ticketId && rich?.tickets.get(item.ticketId);
  const id = useId();
  const { draft, setDraft } = useQuestionDraft(projectId, item, reveal, match);
  const [done, setDone] = useState(false);
  const requestActive = useRef(false);
  const completed = useRef(false);
  const unavailable = action.busy || done || Boolean(item.partial);
  const questions = item.items;
  const questionIndex = questions.length ? Math.min(draft.questionIndex, questions.length - 1) : 0;
  const question = questions[questionIndex];
  const choices = question?.options ?? [];
  const answers = questionAnswers(questions, draft.selections, draft.notes);

  async function run(request: () => Promise<unknown>) {
    if (item.partial || requestActive.current || completed.current) return;
    requestActive.current = true;
    try {
      await action.run(async () => {
        await request();
        completed.current = true;
        setDone(true);
        clearQuestionDraft(projectId, item.id);
      });
    } finally {
      requestActive.current = false;
    }
  }

  function choose(value: string) {
    setDraft((current) => {
      const before = current.selections[questionIndex] ?? [];
      const selected = before.includes(value)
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

  const later = (
    <button
      type="button"
      className="question-later"
      disabled={unavailable}
      onClick={() => setDraft((current) => ({ ...current, collapsed: true }))}
    >
      {t("Handle later")}
    </button>
  );

  return (
    <section
      className="question-root"
      data-collapsed={draft.collapsed || undefined}
      aria-label={t("Waiting for you")}
    >
      <header className="question-head">
        <span className="question-waiting">
          {t("Waiting for you")}
          {questions.length > 1 && (
            <span className="question-progress">
              {questionIndex + 1} / {questions.length}
            </span>
          )}
        </span>
        {ticket && (
          <button
            type="button"
            className="question-ticket"
            title={ticket.title}
            onClick={() =>
              rich?.openBoardRef({
                kind: "ticket",
                ticketId: ticket.id,
                selection: { id: ticket.id },
              })
            }
          >
            <KanbanSquare aria-hidden="true" />
            <span className="truncate">{ticket.title}</span>
          </button>
        )}
      </header>
      <ErrorLine message={action.error} />
      {draft.collapsed ? (
        <div className="question-collapsed">
          <p className="question-folded-subject">{questionSubject(item)}</p>
          <button
            type="button"
            className="question-resume"
            disabled={unavailable}
            onClick={() => setDraft((current) => ({ ...current, collapsed: false }))}
          >
            {t("Resume")}
          </button>
        </div>
      ) : (
        question && (
          <div className="question-body">
            <div className="question-prompt" data-question-index={questionIndex}>
              <Markdown source={question.question} />
            </div>
            {choices.length ? (
              <>
                <fieldset
                  className="question-options"
                  disabled={unavailable}
                  aria-label={t(
                    question.multiSelect ? "Choose one or more options" : "Choose an option",
                  )}
                >
                  {choices.map((choice, optionIndex) => {
                    const optionId = `${id}-${questionIndex}-${optionIndex}`;
                    const selected =
                      draft.selections[questionIndex]?.includes(choice.label) ?? false;
                    return (
                      <div className="question-option" key={choice.label}>
                        <label className="question-choice" htmlFor={optionId}>
                          <input
                            id={optionId}
                            name={`${id}-question-${questionIndex}`}
                            type={question.multiSelect ? "checkbox" : "radio"}
                            checked={selected}
                            onClick={() => {
                              if (!question.multiSelect && selected) choose(choice.label);
                            }}
                            onChange={() => choose(choice.label)}
                          />
                          <span className="question-choice-text">
                            <span className="question-option-label">
                              {choice.label}
                              {question.recommended === choice.label && (
                                <span className="question-recommended">{t("Recommended")}</span>
                              )}
                            </span>
                            {choice.description && (
                              <small className="question-description">{choice.description}</small>
                            )}
                          </span>
                        </label>
                        {choice.preview && (
                          <details className="question-preview">
                            <summary>{t("Preview")}</summary>
                            <Markdown source={choice.preview} />
                          </details>
                        )}
                      </div>
                    );
                  })}
                </fieldset>
                <input
                  className="question-note"
                  type="text"
                  aria-label={t("Custom answer or note…")}
                  placeholder={t("Custom answer or note…")}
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
                className="question-free-text"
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
            <div className="question-footer">
              {later}
              <div className="question-nav">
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
                      void run(() => api.answerQuestion(projectId, item.id, { answers }))
                    }
                  >
                    {t("Submit answers")}
                  </button>
                )}
              </div>
            </div>
          </div>
        )
      )}
    </section>
  );
}
