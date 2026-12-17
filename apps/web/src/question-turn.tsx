import type { RouterQuestion } from "@eevee/protocol";
import { Check, ChevronRight, Minus } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { plainText } from "./markdown-text.ts";
import { QuestionDecision } from "./question-decision.tsx";
import { clearQuestionDraft } from "./question-draft.ts";
import { missingQuestion, questionKey, questionRows } from "./question-transcript.ts";
import {
  type QuestionRow,
  silenceBackgroundCoordination,
  type TranscriptItem,
  type TurnOrigin,
  turnOriginAfter,
} from "./transcript.ts";
import type { TranscriptTarget } from "./transcript-targets.ts";

export function useQuestionRows(
  rows: { prefix: readonly TranscriptItem[]; tail: readonly TranscriptItem[] },
  questions?: readonly RouterQuestion[],
  selected?: { id: string },
  chat = false,
  canLoadEarlier = false,
) {
  const index = useMemo(() => new Map(questions?.map((item) => [item.id, item])), [questions]);
  const prefix = useMemo(
    () => questionRows(rows.prefix, index, undefined, chat),
    [rows.prefix, index, chat],
  );
  const tail = useMemo(
    () => questionRows(rows.tail, index, prefix.seen, chat),
    [rows.tail, index, prefix.seen, chat],
  );
  const questionFound = Boolean(selected && tail.seen.has(selected.id));
  const questionNeedsEarlier = Boolean(
    selected && !questionFound && canLoadEarlier && index.has(selected.id),
  );
  const withFallback = useMemo(() => {
    const fallback = missingQuestion(index, tail.seen, selected?.id, canLoadEarlier);
    return fallback ? [fallback, ...prefix.rows] : prefix.rows;
  }, [index, prefix.rows, tail.seen, selected?.id, canLoadEarlier]);
  const initialOrigin: TurnOrigin | undefined = canLoadEarlier ? "unknown" : undefined;
  const visible = useMemo(() => {
    if (!chat) return { prefix: withFallback, tail: tail.rows };
    const tailOrigin = turnOriginAfter(withFallback) ?? initialOrigin;
    return {
      prefix: silenceBackgroundCoordination(withFallback, initialOrigin),
      tail: silenceBackgroundCoordination(tail.rows, tailOrigin),
    };
  }, [chat, withFallback, tail.rows, initialOrigin]);
  const focus = useMemo(
    () => (selected && !questionNeedsEarlier ? { key: questionKey(selected.id) } : undefined),
    [selected, questionNeedsEarlier],
  );
  const origin = turnOriginAfter(rows.tail) ?? turnOriginAfter(rows.prefix);
  return {
    prefix: visible.prefix,
    tail: visible.tail,
    focus,
    questionNeedsEarlier,
    background: chat && origin === "background",
  };
}

function QuestionReplyNotice({
  item,
  reveal,
}: {
  item: RouterQuestion;
  reveal?: TranscriptTarget | boolean;
}) {
  const { t } = useI18n();
  const details = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (reveal && details.current) details.current.open = true;
  }, [reveal]);
  const withdrawn = item.status === "withdrawn";
  const title = withdrawn ? t("No longer needed") : t("Answered");
  const summary = withdrawn
    ? item.items.map(({ question }) => plainText(question)).join(" · ")
    : (item.answers ?? []).join(" · ");
  return (
    <details className="question-reply" ref={details}>
      <summary>
        {withdrawn ? <Minus /> : <Check />}
        {title}
        {summary && <span className="truncate">· {summary}</span>}
        <ChevronRight />
      </summary>
      {withdrawn ? (
        item.items.map(({ question }, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: questions correspond to item positions.
          <Markdown key={`${index}:${question}`} source={question} />
        ))
      ) : (
        <dl className="question-answers">
          {item.items.map(({ question }, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: answers correspond to question positions in the item.
            <div key={`${index}:${question}`} data-question-index={index}>
              <dt>
                <Markdown source={question} />
              </dt>
              <dd>{item.answers?.[index] || "—"}</dd>
            </div>
          ))}
        </dl>
      )}
    </details>
  );
}

export const QuestionTurn = memo(function QuestionTurn({
  projectId,
  row,
  reveal,
  flashing,
  match,
}: {
  projectId: string;
  row: QuestionRow;
  reveal?: TranscriptTarget;
  flashing: boolean;
  match?: TranscriptTarget;
}) {
  const { item } = row;
  useEffect(() => {
    if (item.status !== "pending") clearQuestionDraft(projectId, item.id);
  }, [projectId, item.id, item.status]);
  return (
    <div
      className="question-turn"
      data-transcript-key={row.key}
      data-flash={flashing || undefined}
      data-match={Boolean(match) || undefined}
      tabIndex={-1}
    >
      {item.status === "pending" ? (
        <QuestionDecision projectId={projectId} item={item} reveal={reveal} match={match} />
      ) : (
        <QuestionReplyNotice item={item} reveal={reveal ?? match} />
      )}
    </div>
  );
});
