import { plainText, type RouterQuestion, TicketId, type TicketSummary } from "@eevee/protocol";
import { ChevronRight, MessageCircleQuestionMark } from "lucide-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useLocale } from "../../i18n.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { Button, Dialog, EmptyState } from "../../ui/index.ts";
import { labels } from "./labels.ts";

export function BoardQuestions({
  pending,
  tickets,
}: {
  pending: readonly RouterQuestion[];
  tickets: ReadonlyMap<TicketId, TicketSummary>;
}) {
  const route = useProjectRoute();
  const text = labels[useLocale()];
  const [choosing, setChoosing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  function open(question: RouterQuestion) {
    if (choosing) flushSync(() => setChoosing(false));
    trigger.current?.focus({ preventScroll: true });
    navigate({ ...route, questionId: question.id });
  }
  return (
    <>
      <Button
        className="bd-questions"
        ref={trigger}
        aria-haspopup="dialog"
        onClick={() => (pending.length === 1 && pending[0] ? open(pending[0]) : setChoosing(true))}
      >
        <MessageCircleQuestionMark size={16} aria-hidden="true" />
        {text.questions}
        {pending.length > 0 && <span>{pending.length}</span>}
      </Button>
      <Dialog
        open={choosing && !route.questionId}
        title={text.questions}
        onClose={() => setChoosing(false)}
      >
        {pending.length === 0 && <EmptyState title={text.noQuestions} />}
        {pending.map((question) => {
          const source = question.ticketId && tickets.get(question.ticketId);
          return (
            <button
              type="button"
              key={question.id}
              className="bd-prompt"
              onClick={() => open(question)}
            >
              <span>
                {question.ticketId && (
                  <small>
                    #{TicketId.number(question.ticketId)}
                    {source && ` · ${source.title}`}
                  </small>
                )}
                {plainText(question.items[0]?.question ?? "") || question.id}
              </span>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          );
        })}
      </Dialog>
    </>
  );
}
