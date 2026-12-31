import { useLocale } from "../../i18n.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { getRoute, navigate } from "../../router-store.ts";
import { useProject } from "../../store/projects-store.ts";
import { Button } from "../../ui/index.ts";
import { ToolLine } from "../../ui/ToolLine.tsx";
import type { Context } from "./context.tsx";
import { askQuestionId, type DecisionView, decisionView } from "./decision-model.ts";
import { labels } from "./labels.ts";
import type { ToolStep } from "./timeline.ts";

export function DecisionCardView({
  view,
  context,
  entryId,
  resultId,
  reveal,
}: {
  view: DecisionView;
  context: Context;
  entryId?: number;
  resultId?: number;
  reveal?: number;
}) {
  const t = labels[useLocale()];
  const openQuestion = () => {
    if (view.questionId) navigate({ ...getRoute(), questionId: view.questionId });
  };
  if (view.status === "withdrawn") {
    return (
      <div
        className="cg-withdrawn"
        data-status="withdrawn"
        data-question-id={view.questionId}
        data-entry-id={entryId}
        data-result-id={resultId}
        data-revealed={reveal !== undefined || undefined}
      >
        <ToolLine
          state="cancelled"
          type="Ask User"
          content={`${t.decisionWithdrawn}${view.questionId ? ` · ${view.questionId}` : ""}`}
          mono={false}
        />
      </div>
    );
  }

  const statusLabel =
    view.status === "pending"
      ? t.decisionPending
      : view.status === "answered"
        ? t.answered
        : t.steps.ask_user;

  return (
    <div
      className="cg-decision"
      data-status={view.status}
      data-question-id={view.questionId}
      data-entry-id={entryId}
      data-result-id={resultId}
      data-revealed={reveal !== undefined || undefined}
    >
      <ToolLine
        state={
          view.status === "pending" ? "question" : view.status === "answered" ? "done" : "waiting"
        }
        type="Ask User"
        content={`${statusLabel}${view.questionId ? ` · ${view.questionId}` : ""}`}
        mono={false}
        onClick={view.questionId ? openQuestion : undefined}
      />
      <div className="cg-decision-body">
        {view.items.map((item, index) => {
          const answer = view.answers?.[index];
          return (
            <div className="cg-decision-item" key={item.question}>
              <div className="cg-decision-question">
                <MarkdownView
                  projectId={context.projectId}
                  source={entryId === undefined ? undefined : { entryId }}
                  text={item.question}
                />
              </div>
              {view.status === "pending" && item.options?.length ? (
                <p className="cg-options-line">
                  {item.options.map((option) => option.label).join(" / ")}
                </p>
              ) : null}
              {view.status === "answered" && answer ? (
                <div className="cg-decision-answer">
                  <span className="cg-answer-prefix">{t.answerPrefix}</span>
                  {answer}
                </div>
              ) : null}
            </div>
          );
        })}
        {view.status === "pending" && view.questionId ? (
          <div className="cg-decision-actions">
            <Button variant="solid" size="sm" onClick={openQuestion}>
              {t.answer}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function DecisionCard({
  step,
  context,
  fallbackAnswers,
  reveal,
}: {
  step: ToolStep;
  context: Context;
  fallbackAnswers?: readonly string[];
  reveal?: number;
}) {
  const { questions } = useProject(context.projectId);
  const questionId = askQuestionId(step);
  const liveQuestion = questionId
    ? questions.find((question) => question.id === questionId)
    : undefined;
  return (
    <DecisionCardView
      view={decisionView(step, liveQuestion, fallbackAnswers)}
      context={context}
      entryId={step.entryId}
      resultId={step.resultId}
      reveal={reveal}
    />
  );
}
