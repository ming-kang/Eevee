import type { ProjectId, QuestionId, RouterQuestion } from "@eevee/protocol";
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
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { plainText } from "./markdown-text.ts";
import type { QuestionLoadState } from "./project-events.tsx";
import { QuestionDecision } from "./question-decision.tsx";
import { clearQuestionDraft } from "./question-draft.ts";
import { missingQuestion, questionRows, questionsNeedingDetails } from "./question-transcript.ts";
import {
  type QuestionRow,
  silenceBackgroundCoordination,
  type TranscriptItem,
  type TurnOrigin,
  turnOriginAfter,
} from "./transcript.ts";
import type { TranscriptTarget } from "./transcript-targets.ts";
import { ErrorLine } from "./ui.tsx";

export function useQuestionRows({
  rows,
  questions,
  selected,
  reveal,
  chat,
  canLoadEarlier,
  locating,
  ensureQuestion,
}: {
  rows: { prefix: readonly TranscriptItem[]; tail: readonly TranscriptItem[] };
  questions?: readonly RouterQuestion[];
  selected?: QuestionId;
  reveal?: string;
  chat: boolean;
  canLoadEarlier: boolean;
  locating: boolean;
  ensureQuestion?: (id: QuestionId, opts?: { readonly force?: boolean }) => void;
}) {
  const index = useMemo(() => new Map(questions?.map((item) => [item.id, item])), [questions]);
  const neededIds = useMemo(
    () =>
      ensureQuestion
        ? questionsNeedingDetails(
            rows.tail.length ? [...rows.prefix, ...rows.tail] : rows.prefix,
            index,
            selected,
          )
        : [],
    [ensureQuestion, rows.prefix, rows.tail, index, selected],
  );
  useEffect(() => {
    if (!ensureQuestion || !neededIds.length) return;
    for (const id of neededIds) ensureQuestion(id);
  }, [ensureQuestion, neededIds]);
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
  const initialOrigin: TurnOrigin | undefined = canLoadEarlier ? "unknown" : undefined;
  const settled = useMemo(
    () => ({
      rows: chat
        ? silenceBackgroundCoordination(withFallback, initialOrigin, reveal)
        : withFallback,
      origin: turnOriginAfter(withFallback) ?? initialOrigin,
    }),
    [chat, withFallback, initialOrigin, reveal],
  );
  const visibleTail = useMemo(
    () => (chat ? silenceBackgroundCoordination(tail.rows, settled.origin, reveal) : tail.rows),
    [chat, tail.rows, settled.origin, reveal],
  );
  return {
    prefix: settled.rows,
    tail: visibleTail,
    background: chat && (turnOriginAfter(rows.tail) ?? settled.origin) === "background",
  };
}

function PendingQuestionLoading({
  item,
  loadState,
  onRetry,
}: {
  item: RouterQuestion;
  loadState?: QuestionLoadState;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const subject = plainText(item.items[0]?.question ?? "");
  const error = loadState?.error ?? "";
  return (
    <section
      className="question-root"
      aria-label={t("Waiting for you")}
      aria-busy={!error || undefined}
    >
      <header className="question-head">
        <span className="question-waiting">{t("Waiting for you")}</span>
      </header>
      <ErrorLine message={error} />
      <div className="question-collapsed">
        <p className="question-folded-subject" role="status">
          {subject || t("Loading…")}
        </p>
        {error && onRetry ? (
          <button type="button" className="question-resume" onClick={onRetry}>
            {t("Retry")}
          </button>
        ) : (
          <span className="question-folded-subject" role="status">
            {t("Loading…")}
          </span>
        )}
      </div>
    </section>
  );
}

function QuestionReplyNotice({
  item,
  reveal,
  loadState,
  onRetry,
}: {
  item: RouterQuestion;
  reveal?: TranscriptTarget | boolean;
  loadState?: QuestionLoadState;
  onRetry?: () => void;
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
  const error = loadState?.error ?? "";
  return (
    <details className="question-reply" ref={details}>
      <summary>
        {withdrawn ? <Minus /> : <Check />}
        {title}
        {summary && <span className="truncate">· {summary}</span>}
        <ChevronRight />
      </summary>
      {item.partial ? (
        <div>
          <ErrorLine message={error} />
          {error && onRetry ? (
            <button type="button" className="button" onClick={onRetry}>
              {t("Retry")}
            </button>
          ) : (
            <p className="question-folded-subject" role="status">
              {t("Loading…")}
            </p>
          )}
        </div>
      ) : withdrawn ? (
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
  loadState,
  onRetry,
}: {
  projectId: ProjectId;
  row: QuestionRow;
  reveal?: TranscriptTarget;
  flashing: boolean;
  match?: TranscriptTarget;
  loadState?: QuestionLoadState;
  onRetry?: () => void;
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
        item.partial ? (
          <PendingQuestionLoading item={item} loadState={loadState} onRetry={onRetry} />
        ) : (
          <QuestionDecision projectId={projectId} item={item} reveal={reveal} match={match} />
        )
      ) : (
        <QuestionReplyNotice
          item={item}
          reveal={reveal ?? match}
          loadState={loadState}
          onRetry={onRetry}
        />
      )}
    </div>
  );
});
