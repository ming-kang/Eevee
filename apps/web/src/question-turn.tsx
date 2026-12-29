import { type ProjectId, plainText, type QuestionId, type RouterQuestion } from "@eevee/protocol";
import { Check, ChevronRight, Minus } from "lucide-react";
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { chatTail } from "./chat-work.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { QuestionDecision } from "./question-decision.tsx";
import { clearQuestionDraft } from "./question-draft.ts";
import { missingQuestion, questionRows, unloadedQuestions } from "./question-transcript.ts";
import {
  type QuestionRow,
  silenceBackgroundCoordination,
  startTurn,
  type TranscriptItem,
  turnAfter,
} from "./transcript.ts";
import type { TranscriptTarget } from "./transcript-targets.ts";

export function useQuestionRows({
  rows,
  questions,
  selected,
  reveal,
  chat,
  locating,
  ensureQuestion,
}: {
  rows: { prefix: readonly TranscriptItem[]; tail: readonly TranscriptItem[] };
  questions?: readonly RouterQuestion[];
  selected?: QuestionId;
  reveal?: string;
  chat: boolean;
  locating: boolean;
  ensureQuestion?: (id: QuestionId) => void;
}) {
  const index = useMemo(() => new Map(questions?.map((item) => [item.id, item])), [questions]);
  const missingPrefix = useMemo(
    () => (ensureQuestion ? unloadedQuestions(rows.prefix, index, selected) : []),
    [ensureQuestion, rows.prefix, index, selected],
  );
  useEffect(() => {
    if (ensureQuestion) for (const id of missingPrefix) ensureQuestion(id);
  }, [ensureQuestion, missingPrefix]);
  useEffect(() => {
    if (!ensureQuestion) return;
    for (const id of unloadedQuestions(rows.tail, index)) {
      if (!missingPrefix.includes(id)) ensureQuestion(id);
    }
  }, [ensureQuestion, rows.tail, index, missingPrefix]);
  const prefix = useMemo(
    () => questionRows(rows.prefix, index, undefined, chat),
    [rows.prefix, index, chat],
  );
  const tail = useMemo(
    () => questionRows(rows.tail, index, prefix.seen, chat),
    [rows.tail, index, prefix.seen, chat],
  );
  const withFallback = useMemo(() => {
    const fallback = missingQuestion(index, tail.seen, selected, locating);
    return fallback ? [fallback, ...prefix.rows] : prefix.rows;
  }, [index, prefix.rows, tail.seen, selected, locating]);
  const settled = useMemo(() => {
    const initial = startTurn();
    return {
      join: chat
        ? chatTail(silenceBackgroundCoordination(withFallback, initial, reveal))
        : undefined,
      turn: turnAfter(withFallback, initial),
    };
  }, [chat, withFallback, reveal]);
  const visible = useMemo(
    () =>
      settled.join
        ? settled.join(silenceBackgroundCoordination(tail.rows, settled.turn, reveal))
        : { prefix: withFallback, tail: tail.rows },
    [tail.rows, settled, reveal, withFallback],
  );
  return {
    ...visible,
    background: chat && turnAfter(tail.rows, settled.turn).asked === false,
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

export const QuestionVisibility = createContext<
  ((id: QuestionId, visible: boolean) => void) | undefined
>(undefined);

export const QuestionTurn = memo(function QuestionTurn({
  projectId,
  row,
  reveal,
  flashing,
  match,
}: {
  projectId: ProjectId;
  row: QuestionRow;
  reveal?: TranscriptTarget;
  flashing: boolean;
  match?: TranscriptTarget;
}) {
  const { item } = row;
  const ref = useRef<HTMLDivElement>(null);
  const visibility = useContext(QuestionVisibility);
  useEffect(() => {
    const node = ref.current;
    const root = node?.closest(".transcript");
    if (!node || !root || !visibility || item.status !== "pending") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry) visibility(item.id, entry.isIntersecting);
      },
      { root, rootMargin: "-20px 0px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      visibility(item.id, false);
    };
  }, [item.id, item.status, visibility]);
  useEffect(() => {
    if (item.status !== "pending") clearQuestionDraft(projectId, item.id);
  }, [projectId, item.id, item.status]);
  return (
    <div
      ref={ref}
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
