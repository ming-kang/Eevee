import {
  type EeveeMessageRef,
  isHistoryMessage,
  type ProjectId,
  type TicketId,
  type TreeRow,
  type WorkerId,
} from "@eevee/protocol";
import {
  ArrowUpRight,
  Bookmark,
  Check,
  ChevronRight,
  Image as ImageIcon,
  Link,
  MessagesSquare,
} from "lucide-react";
import { Suspense } from "react";
import { HistorySummaryDetail } from "./history-summary-detail.tsx";
import { HistoryToolDetail } from "./history-tool-detail.tsx";
import {
  canLink,
  type HistoryRequest,
  historyBodyText,
  historyContext,
  type MarkDraft,
  toolsForRow,
  treeFocus,
  treeRowKey,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { MatchedText } from "./matched-text.tsx";
import type { MessageFocus, Quote } from "./quote.ts";
import { formatMessageTime } from "./transcript.ts";
import { Loading } from "./ui.tsx";

const sources = {
  user: "You",
  assistant: "Router",
  worker: "Worker",
  dispatch: "Dispatch",
  reply: "Reply",
  question: "Question",
  tool: "Tool",
  compaction: "Conversation summary",
  task: "Task",
} as const;

export type HistoryRowProps = {
  projectId: ProjectId;
  conversationId: number;
  queryText: string;
  marked: boolean;
  quote?: Quote;
  draft?: MarkDraft;
  detail?: HistoryRequest;
  onDetail: (request: HistoryRequest) => void;
  onContext?: (request: HistoryRequest) => void;
  onSelect: (row: TreeRow) => void;
  onEdit: (row: TreeRow) => void;
  onLink: (row: TreeRow) => void;
  openTicket: (id: TicketId, workerId?: WorkerId) => void;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
};

export function HistoryRow({
  row,
  active,
  projectId,
  conversationId,
  marked,
  queryText,
  quote,
  draft,
  detail,
  onDetail,
  onContext,
  onSelect,
  onEdit,
  onLink,
  openTicket,
  openMessage,
}: HistoryRowProps & { row: TreeRow; active: boolean }) {
  const { t } = useI18n();
  const { entryId, source, marks, ticketId, imageCount = 0 } = row;
  const mine = marks.some((mark) => mark.author === "user");
  const markLabel = t(mine ? "Edit mark" : marks.length ? "View mark" : "Mark message");
  const link = draft && isHistoryMessage(row) && draft.target.entryId !== entryId;
  const linked = draft?.references.includes(entryId);
  const text = historyBodyText(row);
  const tools = toolsForRow(row);
  const summary = source === "compaction";
  const showSummary = summary && detail?.summaryEntryId === entryId;
  const hasBody = text || imageCount || row.quote || !tools.length;
  const context = historyContext(row, marked, queryText);
  const showMarks = context.marks || draft?.target.entryId === entryId;
  const destination = treeFocus(row, conversationId);
  function openOriginal(target = destination) {
    if (target?.kind === "ticket") openTicket(target.ticketId, target.workerId);
    else if (target) openMessage(target);
  }
  const originalTitle =
    destination?.kind === "ticket"
      ? destination.workerId
        ? t("Open worker {id}", { id: destination.workerId })
        : t("Open ticket {id}", { id: destination.ticketId })
      : destination && t("Open in transcript");
  const detailProps = { projectId, conversationId, entryId, query: queryText };
  const quoteOnly = row.quote && !text && !imageCount;
  return (
    <li
      className="history-entry"
      data-source={source}
      data-row-key={treeRowKey(row)}
      data-active={active || undefined}
      data-linking={link ? linked : undefined}
    >
      <div className="history-meta">
        <span className="history-source">
          {t(sources[source])}
          {row.workerId && ` · ${row.workerId}`}
        </span>
        <time dateTime={new Date(row.at).toISOString()}>{formatMessageTime(row.at)}</time>
        {ticketId && (
          <button
            type="button"
            className="history-ticket-link"
            aria-label={t("Open ticket {id}", { id: ticketId })}
            onClick={() => openTicket(ticketId, row.workerId)}
          >
            {ticketId}
          </button>
        )}
        {!draft && (
          <div className="history-side">
            {isHistoryMessage(row) && (
              <button
                type="button"
                className="icon history-mark-button"
                data-marked={marks.length > 0 || undefined}
                aria-label={markLabel}
                title={markLabel}
                onClick={() => onEdit(row)}
              >
                <Bookmark fill={mine ? "currentColor" : "none"} aria-hidden="true" />
              </button>
            )}
            {onContext && hasBody && !summary && (
              <button
                type="button"
                className="icon"
                aria-label={t("Surrounding context")}
                title={t("Surrounding context")}
                onClick={() => onContext({ around: entryId })}
              >
                <MessagesSquare aria-hidden="true" />
              </button>
            )}
            {summary && <OriginalButton open={() => openOriginal()} />}
          </div>
        )}
      </div>
      {row.quote && !quoteOnly && (
        <blockquote className="history-quote" data-match={context.quote || undefined}>
          <MatchedText text={row.quote} query={queryText} />
        </blockquote>
      )}
      {hasBody && (
        <button
          type="button"
          className="history-main"
          data-history-action
          data-summary={summary || undefined}
          title={summary ? t("Conversation summary") : draft ? undefined : originalTitle}
          onFocus={() => onSelect(row)}
          onClick={() =>
            draft
              ? onLink(row)
              : summary
                ? onDetail({ around: entryId, summaryEntryId: entryId })
                : openOriginal()
          }
          aria-current={active || undefined}
          aria-expanded={summary ? showSummary : undefined}
          aria-pressed={link ? linked : undefined}
          disabled={draft ? !canLink(draft, row) : !destination}
        >
          {link && (
            <span className="history-check" aria-hidden="true">
              {linked ? <Check /> : <Link />}
            </span>
          )}
          {summary && <ChevronRight aria-hidden="true" />}
          {imageCount > 0 && (
            <span className="history-images">
              <ImageIcon aria-hidden="true" />
              {t("{count} images", { count: imageCount })}
            </span>
          )}
          {!showSummary && (text || quoteOnly || !imageCount) && (
            <span className="history-text">
              <MatchedText text={text || row.quote || t(sources[source])} query={queryText} />
            </span>
          )}
          {showSummary && t("Collapse")}
        </button>
      )}
      {showSummary && (
        <Suspense fallback={<Loading />}>
          <HistorySummaryDetail {...detailProps} quote={quote} />
        </Suspense>
      )}
      {marks.length > 0 &&
        (showMarks || marks.some((mark) => mark.text || mark.references.length)) && (
          <div className="history-marks" data-revealed={showMarks || undefined}>
            {marks.map((mark) => (
              <div className="history-mark" key={mark.author}>
                <Bookmark aria-hidden="true" />
                <div>
                  <strong>{t(mark.author === "user" ? "You" : "Router")}</strong>
                  {mark.text && (
                    <p>
                      <MatchedText text={mark.text} query={queryText} />
                    </p>
                  )}
                  {mark.references.map((id) => (
                    <button
                      key={id}
                      type="button"
                      aria-label={t("Open message {id}", { id })}
                      onClick={() => openMessage({ kind: "message", entryId: id })}
                    >
                      m-{id}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      {tools.map((tool) => {
        const expanded = detail?.around === entryId && detail.toolCallId === tool.id;
        const original = treeFocus(row, conversationId, tool);
        return (
          <div className="history-tool-item" key={tool.id}>
            <div className="history-tool-head">
              <button
                type="button"
                className="history-tool-line"
                data-history-action
                data-call-id={tool.id}
                aria-expanded={expanded}
                disabled={!!draft}
                title={t(expanded ? "Hide tool details" : "Show tool details")}
                onFocus={() => onSelect(row)}
                onClick={() => onDetail({ around: entryId, toolCallId: tool.id })}
              >
                <ChevronRight aria-hidden="true" />
                <span className="history-tool-name">
                  <MatchedText text={tool.name || t("Tool")} query={queryText} />
                </span>
                {!expanded && tool.preview && (
                  <span className="history-tool-brief">
                    <MatchedText text={tool.preview} query={queryText} />
                  </span>
                )}
              </button>
              {!draft && original && <OriginalButton tool open={() => openOriginal(original)} />}
            </div>
            {expanded && (
              <Suspense fallback={<Loading />}>
                <HistoryToolDetail
                  {...detailProps}
                  callId={tool.id}
                  quote={original ? quote : undefined}
                />
              </Suspense>
            )}
          </div>
        );
      })}
    </li>
  );
}

function OriginalButton({ tool, open }: { tool?: boolean; open: () => void }) {
  const { t } = useI18n();
  const label = t(tool ? "Open tool in transcript" : "Open in transcript");
  return (
    <button
      type="button"
      className="icon history-original"
      aria-label={label}
      title={label}
      onClick={open}
    >
      <ArrowUpRight aria-hidden="true" />
    </button>
  );
}
