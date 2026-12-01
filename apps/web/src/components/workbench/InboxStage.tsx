import {
  CheckCircleIcon,
  CloseIcon,
  ErrorIcon,
  HelpIcon,
  InboxIcon,
  OpenInNewIcon,
  RateReviewIcon,
  RefreshIcon,
  SendIcon,
  ViewSidebarIcon,
} from "@earendil-works/elanor-icons-react";
import {
  Button,
  IconButton,
  Input,
  SegmentedControl,
  TextArea,
} from "@earendil-works/elanor-react";
import {
  availableTicketActions,
  type InboxItem,
  type ProjectId,
  type ProjectState,
  type QuestionItem,
  type TicketId,
  type TicketView,
} from "@eevee/protocol";
import { useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";
import { partitionInboxItems } from "../../lib/workbench-state.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { Markdown } from "../Markdown.tsx";

type QuestionAnswerDraft = {
  readonly selected: readonly string[];
  readonly custom: string;
  readonly multi: boolean;
};

function questionItemKeys(prefix: string, items: readonly QuestionItem[]): readonly string[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const count = (seen.get(item.question) ?? 0) + 1;
    seen.set(item.question, count);
    return count === 1 ? `${prefix}:${item.question}` : `${prefix}:${item.question}#${count}`;
  });
}

function initialQuestionDrafts(items: readonly QuestionItem[]): QuestionAnswerDraft[] {
  return items.map((item) => ({
    selected: item.recommended ? [item.recommended] : [],
    custom: "",
    multi: false,
  }));
}

function resolveQuestionAnswer(draft: QuestionAnswerDraft): string {
  const parts: string[] = [...draft.selected];
  const trimmed = draft.custom.trim();
  if (trimmed.length > 0 && !parts.includes(trimmed)) {
    parts.push(trimmed);
  }
  return parts.join(", ");
}

function QuestionInboxCard({
  projectId,
  item,
  ticketView,
  onInboxUpdated,
  onOpenTicket,
  onInspectTicket,
}: {
  readonly projectId: ProjectId;
  readonly item: InboxItem & { readonly payload: { readonly kind: "question" } };
  readonly ticketView: TicketView | undefined;
  readonly onInboxUpdated: (updated: InboxItem) => void;
  readonly onOpenTicket: (ticketId: TicketId) => void;
  readonly onInspectTicket: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const [drafts, setDrafts] = useState<QuestionAnswerDraft[]>(() =>
    initialQuestionDrafts(item.payload.items),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const resolvedAnswers = drafts.map(resolveQuestionAnswer);
  const allAnswered = resolvedAnswers.every((answer) => answer.trim().length > 0);
  const qKeys = useMemo(
    () => questionItemKeys(`${item.id}:q`, item.payload.items),
    [item.id, item.payload.items],
  );

  const toggleOption = (idx: number, opt: string) => {
    setDrafts((prev) =>
      prev.map((entry, i) => {
        if (i !== idx) return entry;
        if (entry.multi) {
          const exists = entry.selected.includes(opt);
          return {
            ...entry,
            selected: exists ? entry.selected.filter((x) => x !== opt) : [...entry.selected, opt],
          };
        }
        return {
          ...entry,
          selected: entry.selected.length === 1 && entry.selected[0] === opt ? [] : [opt],
        };
      }),
    );
  };

  const toggleMulti = (idx: number) => {
    setDrafts((prev) =>
      prev.map((entry, i) => {
        if (i !== idx) return entry;
        const nextMulti = !entry.multi;
        return {
          ...entry,
          multi: nextMulti,
          selected:
            !nextMulti && entry.selected.length > 1 ? entry.selected.slice(0, 1) : entry.selected,
        };
      }),
    );
  };

  const setCustom = (idx: number, custom: string) => {
    setDrafts((prev) => prev.map((entry, i) => (i === idx ? { ...entry, custom } : entry)));
  };

  const handleSubmit = async () => {
    if (!allAnswered || submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const res = await api.answerInbox(projectId, item.id, { answers: resolvedAnswers });
      onInboxUpdated(res.item);
      showToast(t("inbox.answeredToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDismiss = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const res = await api.dismissInbox(projectId, item.id);
      onInboxUpdated(res.item);
      showToast(t("inbox.dismissedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <article className="ev-inbox-card" data-kind="question">
      <div className="ev-inbox-card-head">
        <span className="eevee-badge" data-tone="warning">
          <HelpIcon width={13} height={13} />
          <span>{t("inbox.kind.question")}</span>
        </span>
        {item.ticketId && (
          <button
            type="button"
            className="ev-ticket-mention-pill"
            onClick={() => onInspectTicket(item.ticketId as TicketId)}
          >
            @{item.ticketId}
            {ticketView ? ` · ${ticketView.ticket.title}` : ""}
          </button>
        )}
        <span className="ev-inline-muted ev-push-end">{formatRelativeTime(item.createdAt)}</span>
        {item.ticketId && (
          <EvTooltip content={t("inbox.openTicket")} side="top">
            <IconButton
              aria-label={t("inbox.openTicket")}
              onClick={() => onOpenTicket(item.ticketId as TicketId)}
            >
              <OpenInNewIcon width={15} height={15} />
            </IconButton>
          </EvTooltip>
        )}
      </div>

      {error && <div className="ev-error-banner">{error}</div>}

      <div className="ev-inbox-questions">
        {item.payload.items.map((q, idx) => {
          const entry = drafts[idx] ?? { selected: [], custom: "", multi: false };
          const hasOptions = q.options !== undefined && q.options.length > 0;
          return (
            <div key={qKeys[idx]} className="ev-inbox-q-block">
              <div className="ev-inbox-q-head">
                <div className="ev-inbox-q-prompt">
                  <Markdown text={q.question} onInspectTicket={onInspectTicket} />
                </div>
                {hasOptions && (
                  <label className="ev-inbox-multi-toggle">
                    <input
                      type="checkbox"
                      className="ev-native-checkbox"
                      checked={entry.multi}
                      disabled={submitting}
                      onChange={() => toggleMulti(idx)}
                    />
                    <span>{t("inbox.multiSelect")}</span>
                  </label>
                )}
              </div>

              {hasOptions && q.options && (
                <div className="ev-inbox-options">
                  {q.options.map((opt) => {
                    const checked = entry.selected.includes(opt);
                    const isRec = q.recommended === opt;
                    return (
                      <button
                        key={opt}
                        type="button"
                        aria-pressed={checked}
                        className="ev-inbox-option-btn"
                        data-selected={checked || undefined}
                        disabled={submitting}
                        onClick={() => toggleOption(idx, opt)}
                      >
                        <span
                          className="ev-inbox-option-indicator"
                          data-multi={entry.multi || undefined}
                        />
                        <span className="ev-inbox-option-label">{opt}</span>
                        {isRec && (
                          <span className="eevee-badge" data-tone="info">
                            {t("inbox.recommended")}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {hasOptions ? (
                <Input
                  type="text"
                  value={entry.custom}
                  disabled={submitting}
                  onValueChange={(val) => setCustom(idx, val)}
                  placeholder={t("inbox.otherPlaceholder")}
                />
              ) : (
                <TextArea
                  rows={2}
                  value={entry.custom}
                  disabled={submitting}
                  onValueChange={(val) => setCustom(idx, val)}
                  placeholder={t("inbox.answerPlaceholder")}
                />
              )}
            </div>
          );
        })}
      </div>

      <div className="ev-inbox-card-actions">
        <Button
          hierarchy="tertiary"
          density="compact"
          disabled={submitting}
          onClick={() => void handleDismiss()}
        >
          {t("inbox.dismiss")}
        </Button>
        <Button
          hierarchy="primary"
          density="compact"
          iconStart={<SendIcon width={14} height={14} />}
          disabled={!allAnswered}
          pending={submitting}
          onClick={() => void handleSubmit()}
        >
          {t("inbox.submitAnswer")}
        </Button>
      </div>
    </article>
  );
}

function ReviewOrFailureInboxCard({
  projectId,
  item,
  ticketView,
  onInboxUpdated,
  onTicketUpdated,
  onOpenTicket,
  onInspectTicket,
}: {
  readonly projectId: ProjectId;
  readonly item: InboxItem & {
    readonly payload: { readonly kind: "review" } | { readonly kind: "failure" };
  };
  readonly ticketView: TicketView | undefined;
  readonly onInboxUpdated: (updated: InboxItem) => void;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onOpenTicket: (ticketId: TicketId) => void;
  readonly onInspectTicket: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const isReview = item.payload.kind === "review";
  const actions = ticketView ? availableTicketActions(ticketView) : [];
  const canAccept = isReview && ticketView !== undefined && actions.includes("accept");
  const canRetry = !isReview && ticketView !== undefined && actions.includes("retry");

  const handleReply = async () => {
    const trimmed = reply.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.answerInbox(projectId, item.id, { response: trimmed });
      onInboxUpdated(res.item);
      setReply("");
      showToast(t("inbox.answeredToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.dismissInbox(projectId, item.id);
      onInboxUpdated(res.item);
      showToast(t("inbox.dismissedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAcceptTicket = async () => {
    if (!item.ticketId || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const note = reply.trim();
      const res = await api.acceptTicket(projectId, item.ticketId, note ? { note } : undefined);
      onTicketUpdated(res.ticket);
      showToast(t("ticket.acceptedToast", { ticketId: item.ticketId }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRetryTicket = async () => {
    if (!item.ticketId || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.retryTicket(projectId, item.ticketId);
      onTicketUpdated(res.ticket);
      showToast(t("inbox.retriedToast", { ticketId: item.ticketId }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="ev-inbox-card" data-kind={item.payload.kind}>
      <div className="ev-inbox-card-head">
        <span className="eevee-badge" data-tone={isReview ? "info" : "negative"}>
          {isReview ? (
            <RateReviewIcon width={13} height={13} />
          ) : (
            <ErrorIcon width={13} height={13} />
          )}
          <span>{isReview ? t("inbox.kind.review") : t("inbox.kind.failure")}</span>
        </span>
        {item.ticketId && (
          <button
            type="button"
            className="ev-ticket-mention-pill"
            onClick={() => onInspectTicket(item.ticketId as TicketId)}
          >
            @{item.ticketId}
            {ticketView ? ` · ${ticketView.ticket.title}` : ""}
          </button>
        )}
        <span className="ev-inline-muted ev-push-end">{formatRelativeTime(item.createdAt)}</span>
        {item.ticketId && (
          <Button
            hierarchy="tertiary"
            density="compact"
            iconStart={<OpenInNewIcon width={14} height={14} />}
            onClick={() => onOpenTicket(item.ticketId as TicketId)}
          >
            {t("inbox.openTicket")}
          </Button>
        )}
      </div>

      {error && <div className="ev-error-banner">{error}</div>}

      <div className="ev-inbox-card-body">
        {item.payload.kind === "review" ? (
          <Markdown text={item.payload.summary} onInspectTicket={onInspectTicket} />
        ) : (
          <div className="ev-form-stack">
            <div className="ev-inbox-failure-msg">{item.payload.message}</div>
            {item.payload.detail && <pre className="ev-pre">{item.payload.detail}</pre>}
          </div>
        )}
      </div>

      <div className="ev-inbox-reply-row">
        <Input
          type="text"
          value={reply}
          disabled={busy}
          onValueChange={setReply}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && reply.trim()) {
              event.preventDefault();
              void handleReply();
            }
          }}
          placeholder={
            isReview ? t("inbox.reviewReplyPlaceholder") : t("inbox.failureReplyPlaceholder")
          }
        />
      </div>

      <div className="ev-inbox-card-actions">
        <Button
          hierarchy="tertiary"
          density="compact"
          iconStart={<CloseIcon width={14} height={14} />}
          disabled={busy}
          onClick={() => void handleDismiss()}
        >
          {t("inbox.dismiss")}
        </Button>

        <div className="ev-inline-actions ev-push-end">
          {canRetry && (
            <Button
              hierarchy="secondary"
              density="compact"
              iconStart={<RefreshIcon width={14} height={14} />}
              disabled={busy}
              onClick={() => void handleRetryTicket()}
            >
              {t("inbox.retryTicket")}
            </Button>
          )}
          <Button
            hierarchy={canAccept ? "secondary" : "primary"}
            density="compact"
            iconStart={<SendIcon width={14} height={14} />}
            disabled={!reply.trim()}
            pending={busy}
            onClick={() => void handleReply()}
          >
            {t("inbox.reply")}
          </Button>
          {canAccept && (
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<CheckCircleIcon width={14} height={14} />}
              pending={busy}
              onClick={() => void handleAcceptTicket()}
            >
              {t("ticket.action.accept")}
            </Button>
          )}
        </div>
      </div>
    </article>
  );
}

function ResolvedInboxCard({
  item,
  ticketView,
  onOpenTicket,
  onInspectTicket,
}: {
  readonly item: InboxItem;
  readonly ticketView: TicketView | undefined;
  readonly onOpenTicket: (ticketId: TicketId) => void;
  readonly onInspectTicket: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const statusTone =
    item.status === "answered" ? "positive" : item.status === "dismissed" ? "muted" : "warning";
  const resolvedKeys = useMemo(
    () =>
      item.payload.kind === "question" ? questionItemKeys(`${item.id}:rq`, item.payload.items) : [],
    [item.id, item.payload],
  );

  return (
    <article className="ev-inbox-card ev-inbox-card-resolved">
      <div className="ev-inbox-card-head">
        <span className="eevee-badge">{t(`inbox.kind.${item.kind}` as const)}</span>
        <span className="eevee-badge" data-tone={statusTone}>
          {t(`inbox.status.${item.status}` as const)}
        </span>
        {item.ticketId && (
          <button
            type="button"
            className="ev-ticket-mention-pill"
            onClick={() => onInspectTicket(item.ticketId as TicketId)}
          >
            @{item.ticketId}
            {ticketView ? ` · ${ticketView.ticket.title}` : ""}
          </button>
        )}
        <span className="ev-inline-muted ev-push-end">{formatRelativeTime(item.updatedAt)}</span>
        {item.ticketId && (
          <EvTooltip content={t("inbox.openTicket")} side="top">
            <IconButton
              aria-label={t("inbox.openTicket")}
              onClick={() => onOpenTicket(item.ticketId as TicketId)}
            >
              <OpenInNewIcon width={15} height={15} />
            </IconButton>
          </EvTooltip>
        )}
      </div>

      <div className="ev-inbox-card-body">
        {item.payload.kind === "question" ? (
          <div className="ev-inbox-resolved-qa">
            {item.payload.items.map((q, idx) => (
              <div key={resolvedKeys[idx]} className="ev-inbox-resolved-row">
                <div className="ev-inbox-resolved-q">{q.question}</div>
                {item.payload.kind === "question" && item.payload.answers?.[idx] && (
                  <div className="ev-inbox-resolved-a">{item.payload.answers[idx]}</div>
                )}
              </div>
            ))}
          </div>
        ) : item.payload.kind === "review" ? (
          <>
            <Markdown text={item.payload.summary} onInspectTicket={onInspectTicket} />
            {item.payload.response && (
              <div className="ev-inbox-resolved-a">{item.payload.response}</div>
            )}
          </>
        ) : (
          <>
            <div className="ev-inbox-failure-msg">{item.payload.message}</div>
            {item.payload.response && (
              <div className="ev-inbox-resolved-a">{item.payload.response}</div>
            )}
          </>
        )}
      </div>
    </article>
  );
}

export function InboxStage({
  projectId,
  projectState,
  inspectorOpen,
  onToggleInspector,
  onInboxUpdated,
  onTicketUpdated,
  onOpenTicket,
  onInspectTicket,
}: {
  readonly projectId: ProjectId;
  readonly projectState: ProjectState | undefined;
  readonly inspectorOpen: boolean;
  readonly onToggleInspector: () => void;
  readonly onInboxUpdated: (updated: InboxItem) => void;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onOpenTicket: (ticketId: TicketId) => void;
  readonly onInspectTicket: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"pending" | "resolved">("pending");

  const { pending, resolved } = useMemo(
    () => partitionInboxItems(projectState?.inbox ?? []),
    [projectState],
  );

  const ticketsById = useMemo(
    () => new Map((projectState?.tickets ?? []).map((tv) => [tv.ticket.id, tv])),
    [projectState],
  );

  return (
    <section className="ev-page">
      <header className="ev-stage-header">
        <div className="ev-stage-header-lead">
          <InboxIcon width={18} height={18} />
          <h1 className="ev-page-title">{t("nav.inbox")}</h1>
          {pending.length > 0 && (
            <span className="eevee-badge" data-tone="warning">
              {pending.length}
            </span>
          )}
        </div>

        <div className="ev-stage-header-actions">
          <SegmentedControl.Root
            density="compact"
            value={[tab]}
            onValueChange={(vals) => {
              const next = vals[0];
              if (next === "pending" || next === "resolved") setTab(next);
            }}
          >
            <SegmentedControl.Item value="pending">
              {t("inbox.tab.pending", { count: pending.length })}
            </SegmentedControl.Item>
            <SegmentedControl.Item value="resolved">
              {t("inbox.tab.resolved", { count: resolved.length })}
            </SegmentedControl.Item>
          </SegmentedControl.Root>

          <EvTooltip
            content={inspectorOpen ? t("app.collapseInspector") : t("app.expandInspector")}
            side="bottom"
          >
            <IconButton
              aria-label={inspectorOpen ? t("app.collapseInspector") : t("app.expandInspector")}
              onClick={onToggleInspector}
            >
              <ViewSidebarIcon width={17} height={17} />
            </IconButton>
          </EvTooltip>
        </div>
      </header>

      <div className="ev-page-scroll">
        <div className="ev-inbox-stage-list">
          {tab === "pending" ? (
            pending.length === 0 ? (
              <div className="ev-stage-empty">
                <InboxIcon width={32} height={32} className="ev-inline-muted" />
                <h2 className="ev-stage-empty-title">{t("inbox.emptyPendingTitle")}</h2>
                <p className="ev-inline-muted">{t("inbox.emptyPendingHint")}</p>
              </div>
            ) : (
              pending.map((item) => {
                const tv = item.ticketId ? ticketsById.get(item.ticketId) : undefined;
                if (item.payload.kind === "question") {
                  return (
                    <QuestionInboxCard
                      key={item.id}
                      projectId={projectId}
                      item={item as InboxItem & { readonly payload: { readonly kind: "question" } }}
                      ticketView={tv}
                      onInboxUpdated={onInboxUpdated}
                      onOpenTicket={onOpenTicket}
                      onInspectTicket={onInspectTicket}
                    />
                  );
                }
                return (
                  <ReviewOrFailureInboxCard
                    key={item.id}
                    projectId={projectId}
                    item={
                      item as InboxItem & {
                        readonly payload:
                          | { readonly kind: "review" }
                          | { readonly kind: "failure" };
                      }
                    }
                    ticketView={tv}
                    onInboxUpdated={onInboxUpdated}
                    onTicketUpdated={onTicketUpdated}
                    onOpenTicket={onOpenTicket}
                    onInspectTicket={onInspectTicket}
                  />
                );
              })
            )
          ) : resolved.length === 0 ? (
            <div className="ev-empty-box">{t("inbox.emptyResolved")}</div>
          ) : (
            resolved.map((item) => (
              <ResolvedInboxCard
                key={item.id}
                item={item}
                ticketView={item.ticketId ? ticketsById.get(item.ticketId) : undefined}
                onOpenTicket={onOpenTicket}
                onInspectTicket={onInspectTicket}
              />
            ))
          )}
        </div>
      </div>
    </section>
  );
}
