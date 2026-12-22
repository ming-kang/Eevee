import { type ProjectId, plainText, type RouterQuestion } from "@eevee/protocol";
import { ChevronLeft, ChevronRight, KanbanSquare, LoaderCircle } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import {
  answersComplete,
  chooseOption,
  clearQuestionDraft,
  type QuestionDraft,
  questionAnswers,
  readQuestionDraft,
  replaceAt,
  restoreQuestionSelections,
  writeQuestionDraft,
} from "./question-draft.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import type { TranscriptTarget } from "./transcript-targets.ts";
import { ErrorLine } from "./ui.tsx";

const SUBJECT_CHARACTERS = 160;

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
  const answers = questionAnswers(questions, draft);
  const last = questionIndex >= questions.length - 1;
  const listed = draft.selections[questionIndex] ?? [];
  const ownChosen = draft.ownChosen[questionIndex] ?? false;
  const own = draft.own[questionIndex] ?? "";
  const body = useRef<HTMLDivElement>(null);
  const focusNext = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the next question's controls appear with its index.
  useLayoutEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    const controls = body.current?.querySelectorAll<HTMLElement>(
      ".question-options input, .question-free-text",
    );
    const chosen = Array.from(controls ?? []).find(
      (control) => control instanceof HTMLInputElement && control.checked,
    );
    (chosen ?? controls?.[0])?.focus();
  }, [questionIndex]);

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

  const choose = (choice: Parameters<typeof chooseOption>[2]) =>
    setDraft((current) => chooseOption(current, questionIndex, choice, question?.multiSelect));

  const writeOwn = (text: string) =>
    setDraft((current) => ({
      ...(choices.length && !ownChosen && text
        ? chooseOption(current, questionIndex, "own", question?.multiSelect)
        : current),
      own: replaceAt(current.own, questionIndex, text, ""),
    }));

  function advance() {
    if (unavailable) return;
    if (last) {
      if (answersComplete(answers))
        void run(() => api.answerQuestion(projectId, item.id, { answers }));
      return;
    }
    if (!answers[questionIndex]?.trim()) return;
    focusNext.current = true;
    setDraft((current) => ({ ...current, questionIndex: questionIndex + 1 }));
  }

  function advanceOnEnter(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    if (event.nativeEvent.keyCode === 229) return;
    const target = event.target;
    const modified = event.metaKey || event.ctrlKey;
    if (
      !(target instanceof HTMLInputElement) &&
      !(target instanceof HTMLTextAreaElement && modified)
    )
      return;
    event.preventDefault();
    advance();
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
          // biome-ignore lint/a11y/noStaticElementInteractions: Enter moves on from any field inside.
          <div className="question-body" ref={body} onKeyDown={advanceOnEnter}>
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
                    const selected = listed.includes(choice.label);
                    return (
                      <div className="question-option" key={choice.label}>
                        <label className="question-choice" htmlFor={optionId}>
                          <input
                            id={optionId}
                            name={`${id}-question-${questionIndex}`}
                            type={question.multiSelect ? "checkbox" : "radio"}
                            checked={selected}
                            onClick={() => {
                              if (!question.multiSelect && selected) choose(choice);
                            }}
                            onChange={() => choose(choice)}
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
                  <div className="question-choice question-own">
                    <input
                      name={`${id}-question-${questionIndex}`}
                      type={question.multiSelect ? "checkbox" : "radio"}
                      aria-label={t("Other…")}
                      checked={ownChosen}
                      onClick={() => {
                        if (!question.multiSelect && ownChosen) choose("own");
                      }}
                      onChange={() => choose("own")}
                    />
                    <input
                      type="text"
                      aria-label={t("Your own answer")}
                      placeholder={t("Other…")}
                      value={own}
                      onChange={(event) => writeOwn(event.target.value)}
                    />
                  </div>
                </fieldset>
                {listed.length > 0 && (
                  <input
                    className="question-note"
                    type="text"
                    aria-label={t("Add a note (optional)")}
                    placeholder={t("Add a note (optional)")}
                    value={draft.notes[questionIndex] ?? ""}
                    disabled={unavailable}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        notes: replaceAt(current.notes, questionIndex, event.target.value, ""),
                      }))
                    }
                  />
                )}
              </>
            ) : (
              <textarea
                className="question-free-text"
                aria-label={t("Answer {count}", { count: questionIndex + 1 })}
                placeholder={t("Answer")}
                rows={3}
                value={own}
                disabled={unavailable}
                onChange={(event) => writeOwn(event.target.value)}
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
                {!last ? (
                  <button
                    type="button"
                    className="button"
                    disabled={unavailable || !answers[questionIndex]?.trim()}
                    onClick={advance}
                  >
                    {t("Next question")} <ChevronRight aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="primary"
                    disabled={unavailable || !answersComplete(answers)}
                    aria-busy={action.busy}
                    onClick={advance}
                  >
                    {action.busy && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                    {t(action.busy ? "Submitting…" : "Submit answers")}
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
