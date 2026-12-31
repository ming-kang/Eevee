import { type CompactionSummary, type ProjectId, plainText } from "@eevee/protocol";
import { ArrowUpRight, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { getRoute, navigate } from "../../router-store.ts";
import { Button, errorToast } from "../../ui/index.ts";
import type { Context } from "./Evidence.tsx";
import { Fold } from "./Fold.tsx";
import { labels, timeOf } from "./labels.ts";
import { MessageActions } from "./MessageActions.tsx";
import { type FailureRow, messageOrigin, type NoticeRow } from "./timeline.ts";
import "./group.css";

export function Notice({
  row,
  projectId,
  reveal,
}: {
  row: NoticeRow;
  projectId: ProjectId;
  reveal?: number;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const { ticketId, workerId, questionId, answerEntryId } = row;
  const subject = [row.title ?? t[row.source], workerId ?? ticketId].filter(Boolean).join(" · ");
  function open() {
    if (questionId) navigate({ ...getRoute(), questionId });
    else if (ticketId)
      navigate({
        projectId,
        view: "ticket",
        ticketId,
        workerId,
        entry: answerEntryId ? String(answerEntryId) : undefined,
      });
  }
  const message = (
    <div data-ct-quote={row.entryId}>
      <MarkdownView
        projectId={projectId}
        source={messageOrigin(row)}
        text={row.text || row.title || ""}
      />
    </div>
  );
  if (row.source === "router") {
    return (
      <article
        className="ct-notice ct-delegation"
        aria-label={t.router}
        data-source={row.source}
        data-entry-id={row.entryId}
      >
        <div className="ct-sender" data-side="end">
          {ticketId || questionId ? (
            <Button className="ct-source" title={subject} size="sm" onClick={open}>
              <span>{t.router}</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </Button>
          ) : (
            <strong>{t.router}</strong>
          )}
        </div>
        <div className="ct-bubble">
          {row.status === "failed" && <span className="ct-failed">{t.failed}</span>}
          {row.status === "stopped" && <span>{t.stopped}</span>}
          {message}
        </div>
        <MessageActions side="end" at={row.at} text={row.text || row.title} />
      </article>
    );
  }
  if (row.source === "answered") {
    if (row.hasAskCard && row.redundantAnswered) {
      return (
        <span
          className="cg-locate-point"
          data-entry-id={row.entryId}
          data-answered-anchor={questionId}
          data-revealed={reveal !== undefined || undefined}
        />
      );
    }
    if (row.hasAskCard && row.askResultId !== undefined) {
      return (
        <div className="cg-receipt" data-answered-dedupe={questionId} data-entry-id={row.entryId}>
          <span>
            {t.answered}
            {questionId ? ` · ${questionId}` : ""}
          </span>
          <Button
            size="sm"
            onClick={() => navigate({ ...getRoute(), entry: String(row.askResultId) })}
          >
            {t.backToDecision}
          </Button>
        </div>
      );
    }
    return (
      <div
        className="cg-decision"
        data-status="answered"
        data-question-id={questionId}
        data-entry-id={row.entryId}
      >
        <div className="cg-decision-kicker">
          <span>{t.answered}</span>
          {questionId && <span>· {questionId}</span>}
        </div>
        <div className="cg-decision-answer">
          <MarkdownView projectId={projectId} source={messageOrigin(row)} text={row.text} />
        </div>
      </div>
    );
  }
  const routine = row.source === "worker" && row.status !== "failed" && row.status !== "stopped";
  const body = (
    <div className="ct-notice" data-source={row.source} data-entry-id={row.entryId}>
      <div className="ct-byline">
        {ticketId || questionId ? (
          <Button className="ct-source" title={subject} size="sm" onClick={open}>
            <span>{subject}</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </Button>
        ) : (
          <span>{subject}</span>
        )}
        {row.status === "failed" && <span className="ct-failed">{t.failed}</span>}
        {row.status === "stopped" && <span>{t.stopped}</span>}
        <time>{timeOf(locale, row.at)}</time>
      </div>
      {routine && row.text.length > 140 ? (
        <Fold
          label={
            <span className="ct-process-title">
              {plainText(row.text.slice(0, 220)) || t.details}
            </span>
          }
          reveal={reveal}
        >
          {message}
        </Fold>
      ) : (
        message
      )}
    </div>
  );
  if (row.source === "ticket" || row.source === "system") {
    return (
      <Fold label={<span className="ct-process-title">{subject}</span>} reveal={reveal}>
        {body}
      </Fold>
    );
  }
  return body;
}

export function Summary({
  entryId,
  summary,
  projectId,
  reveal,
}: {
  entryId?: number;
  summary: CompactionSummary;
  projectId: ProjectId;
  reveal?: number;
}) {
  const t = labels[useLocale()];
  return (
    <Fold className="ct-summary" label={t.compaction} reveal={reveal}>
      <MarkdownView projectId={projectId} source={messageOrigin({ entryId })} text={summary.text} />
      {summary.sections.map((section) => (
        <Fold key={section.kind} label={section.ticketId ?? section.kind}>
          <MarkdownView
            projectId={projectId}
            source={messageOrigin({ entryId })}
            text={section.text}
          />
        </Fold>
      ))}
      {summary.files?.paths.length ? (
        <Fold label={t.file}>
          <pre>{summary.files.paths.join("\n")}</pre>
        </Fold>
      ) : null}
    </Fold>
  );
}

export function Failure({
  row,
  context,
  reveal,
  connected,
}: {
  row: FailureRow;
  context: Context;
  reveal?: number;
  connected: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const t = labels[useLocale()];
  const { projectId, owner } = context;
  const liveError = row.state === "failed";
  const canRetry = liveError && owner.kind === "router" && row.reason !== "nothing_to_answer";
  const title = liveError ? t.error : row.state === "retrying" ? t.retrying : t.pastError;
  const detail = row.attempts.at(-1)?.text;
  async function retry() {
    if (busy || !canRetry || !connected) return;
    setBusy(true);
    try {
      await client.retryRouter(projectId);
    } catch (error) {
      errorToast(t.retryFailed, error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ct-error" data-failed={liveError}>
      <Fold
        reveal={reveal}
        label={
          <>
            <TriangleAlert size={14} aria-hidden="true" />
            <span className="ct-process-title" title={detail}>
              {title}
              {detail && ` · ${detail}`}
            </span>
          </>
        }
      >
        {row.attempts.length > 1 && <strong>{t.attempts(row.attempts.length)}</strong>}
        {row.attempts.map((attempt) => (
          <pre key={attempt.key} data-entry-id={attempt.entryId}>
            {attempt.text || t.error}
          </pre>
        ))}
      </Fold>
      {canRetry && (
        <Button size="sm" disabled={!connected} loading={busy} onClick={retry}>
          {t.retry}
        </Button>
      )}
      {liveError && row.reason === "no_model" && (
        <Button
          size="sm"
          onClick={() => navigate({ projectId, view: "settings", section: "models" })}
        >
          {t.openSettings}
        </Button>
      )}
    </div>
  );
}
