import { type ProjectId, plainText, type RouterQuestion } from "@eevee/protocol";
import { ChevronLeft, ChevronRight, KanbanSquare, LoaderCircle } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
  const promptId = `${id}-prompt`;
  const { draft, setDraft } = useQuestionDraft(projectId, item, reveal, match);
  const [done, setDone] = useState(false);
  const requestActive = useRef(false);
  const completed = useRef(false);
  const unavailable = action.busy || done;
  const questions = item.items;
  const questionIndex = questions.length ? Math.min(draft.questionIndex, questions.length - 1) : 0;
  const question = questions[questionIndex];
  const choices = question?.options ?? [];
  const answers = questionAnswers(questions, draft);
  const last = questionIndex >= questions.length - 1;
  const listed = draft.selections[questionIndex] ?? [];
  const ownChosen = draft.ownChosen[questionIndex] ?? false;
  const own = draft.own[questionIndex] ?? "";
  const body = useRef<HTMLFormElement>(null);
  const resume = useRef<HTMLButtonElement>(null);

  function focusAnswer() {
    const controls = body.current?.querySelectorAll<HTMLElement>(
      ".question-options input, .question-free-text",
    );
    const chosen = Array.from(controls ?? []).find(
      (control) => control instanceof HTMLInputElement && control.checked,
    );
    (chosen ?? controls?.[0])?.focus();
  }

  async function run(request: () => Promise<unknown>) {
    if (requestActive.current || completed.current) return;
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

  function choose(choice: Parameters<typeof chooseOption>[2]) {
    const update = () =>
      setDraft((current) => chooseOption(current, questionIndex, choice, question?.multiSelect));
    if (choice === "own" || listed.length) return update();
    flushSync(update);
    const form = body.current;
    const panel = form?.closest(".transcript");
    if (form && panel && form.clientHeight <= panel.clientHeight) {
      form.scrollIntoView({ block: "nearest", behavior: "instant" });
    }
  }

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
    flushSync(() => setDraft((current) => ({ ...current, questionIndex: questionIndex + 1 })));
    focusAnswer();
  }

  const later = (
    <button
      type="button"
      className="question-later"
      disabled={unavailable}
      onClick={(event) => {
        flushSync(() => setDraft((current) => ({ ...current, collapsed: true })));
        if (event.detail === 0) resume.current?.focus();
      }}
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
      <ErrorLine message={action.error} />
      {draft.collapsed ? (
        <div className="question-collapsed">
          <p className="question-folded-subject">{questionSubject(item)}</p>
          <button
            type="button"
            className="question-resume"
            ref={resume}
            disabled={unavailable}
            onClick={(event) => {
              flushSync(() => setDraft((current) => ({ ...current, collapsed: false })));
              if (event.detail === 0) focusAnswer();
            }}
          >
            {t("Resume")}
          </button>
        </div>
      ) : (
        question && (
          <form
            className="question-body"
            ref={body}
            onSubmit={(event) => {
              event.preventDefault();
              advance();
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
              if (event.nativeEvent.isComposing || event.target instanceof HTMLButtonElement)
                return;
              event.preventDefault();
              advance();
            }}
          >
            <div id={promptId} className="question-prompt" data-question-index={questionIndex}>
              <Markdown source={question.question} />
            </div>
            {choices.length ? (
              <>
                <fieldset
                  className="question-options"
                  disabled={unavailable}
                  aria-labelledby={promptId}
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
                      aria-label={t("Your own answer")}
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
                    aria-label={t("Add a note")}
                    placeholder={t("Add a note")}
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
                aria-labelledby={promptId}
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
                  <span className="question-progress">
                    {questionIndex + 1} / {questions.length}
                  </span>
                )}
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
                    type="submit"
                    className="button"
                    disabled={unavailable || !answers[questionIndex]?.trim()}
                  >
                    <span>{t("Next question")}</span> <ChevronRight aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="primary"
                    disabled={unavailable || !answersComplete(answers)}
                    aria-busy={action.busy}
                  >
                    {action.busy && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                    <span>{t(action.busy ? "Submitting…" : "Submit answers")}</span>
                  </button>
                )}
              </div>
            </div>
          </form>
        )
      )}
    </section>
  );
}
