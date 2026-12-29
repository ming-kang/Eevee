import { type ProjectId, QuestionId, type QuestionItem, TicketId } from "@eevee/protocol";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { MarkdownView } from "../render/MarkdownView.tsx";
import { getRoute, useRoute } from "../router-store.ts";
import { useProject } from "../store/projects-store.ts";
import { Button, Dialog, ErrorBanner, Spinner } from "../ui/index.ts";
import {
  answersComplete,
  type Draft,
  emptyDraft,
  selectOption,
  serializeAnswers,
} from "./answers.ts";
import { readDrafts, saveDrafts } from "./drafts.ts";
import { labels } from "./labels.ts";
import "./question.css";

type QuestionDialogProps = { questionId: string; open: boolean; onClose: () => void };

export function QuestionDialog({ questionId, open, onClose }: QuestionDialogProps) {
  const { projectId } = useRoute();
  const text = labels[useLocale()];
  if (!open) return null;
  if (!projectId || !QuestionId.is(questionId)) {
    return (
      <Dialog open title={text.title} onClose={onClose}>
        <ErrorBanner error={text.invalid} />
      </Dialog>
    );
  }
  return (
    <QuestionForm
      key={`${projectId}/${questionId}`}
      projectId={projectId}
      questionId={questionId}
      onClose={onClose}
    />
  );
}

function QuestionForm({
  projectId,
  questionId,
  onClose,
}: {
  projectId: ProjectId;
  questionId: QuestionId;
  onClose: () => void;
}) {
  const text = labels[useLocale()];
  const groupId = useId();
  const { tickets, questions } = useProject(projectId);
  const { data, error, loading, refresh } = useQuery(`${projectId}/${questionId}`, true, (signal) =>
    client.getQuestion(projectId, questionId, signal),
  );
  const live = questions.find((question) => question.id === questionId);
  const item = live && live.status !== "pending" ? live : data?.item;
  const pending = item?.status === "pending";
  const source = tickets.find((ticket) => ticket.id === item?.ticketId);
  const [drafts, setDrafts] = useState(() => readDrafts(projectId, questionId));
  const answers = serializeAnswers(item?.items ?? [], drafts);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (item?.status && item.status !== "pending") saveDrafts(projectId, questionId, []);
  }, [projectId, questionId, item?.status]);

  function update(index: number, draft: Draft) {
    const next = drafts.slice();
    next[index] = draft;
    setDrafts(next);
    saveDrafts(projectId, questionId, next);
  }

  async function submit() {
    if (!pending || request.current || !answersComplete(answers)) return;
    const route = getRoute();
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setFailure(undefined);
    try {
      await client.answerQuestion(projectId, questionId, { answers }, controller.signal);
      if (controller.signal.aborted) return;
      saveDrafts(projectId, questionId, []);
      if (getRoute() === route) onClose();
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error);
    } finally {
      request.current = undefined;
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      title={item ? text[item.status] : text.title}
      onClose={onClose}
      className="q-dialog"
      footer={
        <>
          {pending && failure != null && (
            <div className="q-error">
              <ErrorBanner error={failure} />
            </div>
          )}
          <Button onClick={onClose}>{pending ? text.later : text.close}</Button>
          {pending && (
            <Button
              variant="solid"
              loading={saving}
              disabled={!answersComplete(answers)}
              aria-keyshortcuts="Control+Enter Meta+Enter"
              onClick={submit}
            >
              <span className="q-submit">{text.submit}</span>
            </Button>
          )}
        </>
      }
    >
      {!item && loading && <Spinner />}
      {!item && error != null && <ErrorBanner error={error} onRetry={refresh} />}
      {item?.ticketId && (
        <div className="q-source">
          #{TicketId.number(item.ticketId)}
          {source && ` · ${source.title}`}
        </div>
      )}
      {item?.items.map((question, index) => {
        const number = index + 1;
        const promptId = `${groupId}-${number}`;
        return (
          <fieldset
            className="q-section"
            key={number}
            disabled={saving}
            aria-labelledby={promptId}
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                !(event.ctrlKey || event.metaKey) ||
                event.nativeEvent.isComposing ||
                event.defaultPrevented ||
                !(
                  event.target instanceof Element &&
                  event.target.matches(".q-option input, .q-input")
                )
              )
                return;
              event.preventDefault();
              void submit();
            }}
          >
            <div className="q-prompt" id={promptId}>
              {item.items.length > 1 && <span>{number}.</span>}
              <MarkdownView text={question.question} projectId={projectId} />
              {pending && question.multiSelect && (
                <small className="q-multiple">{text.multiple}</small>
              )}
            </div>
            {pending ? (
              <AnswerFields
                projectId={projectId}
                item={question}
                draft={drafts[index] ?? emptyDraft()}
                update={(draft) => update(index, draft)}
              />
            ) : (
              item.answers?.[index] && <div className="q-answer">{item.answers[index]}</div>
            )}
          </fieldset>
        );
      })}
    </Dialog>
  );
}

function leaveEditor(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.currentTarget.blur();
}

function AnswerFields({
  projectId,
  item,
  draft,
  update,
}: {
  projectId: ProjectId;
  item: QuestionItem;
  draft: Draft;
  update: (draft: Draft) => void;
}) {
  const text = labels[useLocale()];
  const name = useId();
  const type = item.multiSelect ? "checkbox" : "radio";
  const options = item.options ?? [];
  const useNote = draft.selected.length > 0 && !draft.includeCustom;
  const custom = (includeCustom: boolean, value = draft.custom) =>
    update({
      ...draft,
      custom: value,
      includeCustom,
      selected: item.multiSelect ? draft.selected : [],
    });
  return (
    <>
      {options.length > 0 && (
        <div className="q-options">
          {options.map((option) => {
            const selected = draft.selected.includes(option.label);
            return (
              <div key={option.label}>
                <label className="q-option">
                  <input
                    type={type}
                    name={name}
                    checked={selected}
                    onChange={() => update(selectOption(draft, item, option.label))}
                  />
                  <span>
                    {option.label}
                    {option.label === item.recommended && (
                      <small className="q-recommended">{text.recommended}</small>
                    )}
                    {option.description && (
                      <span className="q-description">{option.description}</span>
                    )}
                  </span>
                </label>
                {option.preview && (
                  <details className="q-preview">
                    <summary>{text.preview}</summary>
                    <MarkdownView text={option.preview} projectId={projectId} />
                  </details>
                )}
              </div>
            );
          })}
          <label className="q-option">
            <input
              type={type}
              name={name}
              checked={draft.includeCustom}
              onChange={(event) => custom(event.target.checked)}
            />
            {text.custom}
          </label>
        </div>
      )}
      <textarea
        className="q-input"
        rows={3}
        aria-label={useNote ? text.note : options.length ? text.custom : item.question}
        placeholder={useNote ? text.note : text.placeholder}
        value={useNote ? draft.note : draft.custom}
        onKeyDown={leaveEditor}
        onChange={(event) =>
          useNote
            ? update({ ...draft, note: event.target.value })
            : custom(true, event.target.value)
        }
      />
      {draft.includeCustom && draft.selected.length > 0 && (
        <textarea
          className="q-input"
          rows={1}
          aria-label={text.note}
          placeholder={text.note}
          value={draft.note}
          onKeyDown={leaveEditor}
          onChange={(event) => update({ ...draft, note: event.target.value })}
        />
      )}
    </>
  );
}
