import {
  type EeveeMessageRef,
  isHistoryMessage,
  type ProjectId,
  type TicketId,
  type TreeQuery,
  type TreeRow,
  type TreeToolSummary,
  type WorkerId,
} from "@eevee/protocol";
import { ArrowUpRight, Bookmark, Check, ChevronRight, Link, Quote } from "lucide-react";
import { Suspense, useState } from "react";
import { HistoryToolDetail } from "./history-tool-detail.tsx";
import {
  canLink,
  historyContext,
  type MarkDraft,
  treeFocus,
  treePreview,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { MatchedText } from "./matched-text.tsx";
import type { MessageFocus } from "./quote.ts";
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
  compaction: "Compaction",
  task: "Task",
} as const;

export function toolDetailKey(row: TreeRow, callId: string) {
  return `${row.entryId}:${row.workerId ?? ""}:${callId}`;
}

export function HistoryRow({
  projectId,
  row,
  rowKey,
  conversationId,
  mode,
  queryText,
  active,
  draft,
  openToolDetails,
  onToggleToolDetail,
  onChoose,
  onSelect,
  onEdit,
  openTicket,
  openMessage,
}: {
  projectId: ProjectId;
  row: TreeRow;
  rowKey: string;
  conversationId: number;
  mode: TreeQuery["mode"];
  queryText: string;
  active: boolean;
  draft?: MarkDraft;
  openToolDetails: ReadonlySet<string>;
  onToggleToolDetail: (callId: string) => void;
  onChoose: (row: TreeRow) => void;
  onSelect: (row: TreeRow) => void;
  onEdit: (row: TreeRow) => void;
  openTicket: (id: TicketId, workerId?: WorkerId) => void;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
}) {
  const { t } = useI18n();
  const { entryId, source, marks, tools = [] } = row;
  const mine = marks.some((mark) => mark.author === "user");
  const link = draft && isHistoryMessage(row) && draft.target.entryId !== entryId;
  const linked = draft?.references.includes(entryId);
  const label = t(mine ? "Edit mark" : marks.length ? "View mark" : "Mark message");
  const context = historyContext(row, mode, queryText);
  const [expanded, setExpanded] = useState(false);
  const showQuote = expanded || context.quote;
  const quoteLabel = t(showQuote ? "Hide quote" : "View quote");
  const text =
    source === "tool" && tools.length ? "" : source === "user" ? row.preview : treePreview(row);
  const ticketId = row.ticketId;

  return (
    <li
      className="history-row"
      data-active={active || undefined}
      data-linking={link ? linked : undefined}
      data-row-key={rowKey}
      data-entry-id={entryId}
    >
      <div className="history-line">
        <time className="history-time" dateTime={new Date(row.at).toISOString()}>
          {formatMessageTime(row.at)}
        </time>
        <div className="history-body">
          <button
            type="button"
            className="history-main"
            onClick={() => onChoose(row)}
            onFocus={() => onSelect(row)}
            aria-current={active}
            aria-pressed={link ? linked : undefined}
            disabled={!!draft && !canLink(draft, row)}
          >
            {link && (
              <span className="history-check" aria-hidden="true">
                {linked ? <Check /> : <Link />}
              </span>
            )}
            <span className="history-content">
              {(source !== "user" || !text) && (
                <span className="history-meta">
                  <span className="history-source">{t(sources[source])}</span>
                  {row.workerId && <span className="history-ref-id">{row.workerId}</span>}
                </span>
              )}
              {text && (
                <span className="history-text">
                  <MatchedText text={text} query={queryText} />
                </span>
              )}
            </span>
          </button>
          {row.quote && showQuote && (
            <blockquote className="history-quote">
              <MatchedText text={row.quote} query={queryText} />
            </blockquote>
          )}
          {marks.length > 0 && (context.marks || draft?.target.entryId === entryId) && (
            <div className="history-marks">
              {marks.map((mark) => (
                <div className="history-mark" key={mark.author}>
                  <Bookmark aria-hidden="true" />
                  <div>
                    <strong>{t(mark.author === "user" ? "You" : "Router")}</strong>
                    {mark.text && (
                      <span className="history-mark-text">
                        {" "}
                        · <MatchedText text={mark.text} query={queryText} />
                      </span>
                    )}
                    {mark.references.map((id) => (
                      <button
                        type="button"
                        key={id}
                        className="history-mark-ref"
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
          {tools.length > 0 && (
            <div className="history-tool-list">
              {tools.map((tool) => {
                const dKey = toolDetailKey(row, tool.id);
                return (
                  <ToolLine
                    key={tool.id}
                    projectId={projectId}
                    entryId={entryId}
                    tool={tool}
                    query={queryText}
                    detailOpen={openToolDetails.has(dKey)}
                    toolKey={dKey}
                    onToggle={() => onToggleToolDetail(tool.id)}
                    onOpenTranscript={() =>
                      openMessage(treeFocus({ ...row, toolCallId: tool.id }, conversationId))
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
        <div className="history-side">
          {ticketId && (
            <button
              type="button"
              className="history-ticket-link"
              title={t("Open ticket {id}", { id: ticketId })}
              aria-label={t("Open ticket {id}", { id: ticketId })}
              onClick={() => openTicket(ticketId, row.workerId)}
            >
              {ticketId}
            </button>
          )}
          {row.quote && !context.quote && (
            <button
              type="button"
              className="icon history-quote-button"
              aria-label={quoteLabel}
              title={quoteLabel}
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <Quote />
            </button>
          )}
          {!draft && isHistoryMessage(row) && (
            <button
              type="button"
              className="icon history-mark-button"
              data-marked={marks.length > 0 || undefined}
              title={label}
              aria-label={label}
              onClick={() => onEdit(row)}
            >
              <Bookmark fill={mine ? "currentColor" : "none"} />
            </button>
          )}
          {!draft && (
            <button
              type="button"
              className="icon history-open-original"
              title={t("Open in transcript")}
              aria-label={t("Open in transcript")}
              onClick={() => openMessage(treeFocus(row, conversationId))}
            >
              <ArrowUpRight aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

function ToolLine({
  projectId,
  entryId,
  tool,
  query,
  detailOpen,
  toolKey,
  onToggle,
  onOpenTranscript,
}: {
  projectId: ProjectId;
  entryId: number;
  tool: TreeToolSummary;
  query: string;
  detailOpen: boolean;
  toolKey: string;
  onToggle: () => void;
  onOpenTranscript: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="history-tool-item" data-tool-key={toolKey}>
      <div className="history-tool-head">
        <button
          type="button"
          className="history-tool-line"
          aria-expanded={detailOpen}
          title={detailOpen ? t("Hide tool details") : t("Show tool details")}
          onClick={onToggle}
        >
          <ChevronRight aria-hidden="true" />
          <span className="history-tool-name">
            <MatchedText text={tool.name || t("Tool")} query={query} />
          </span>
          {tool.preview && (
            <span className="history-tool-brief" title={tool.preview}>
              <MatchedText text={tool.preview} query={query} />
            </span>
          )}
        </button>
        <button
          type="button"
          className="icon history-tool-jump"
          title={t("Open tool in transcript")}
          aria-label={t("Open tool in transcript")}
          onClick={onOpenTranscript}
        >
          <ArrowUpRight aria-hidden="true" />
        </button>
      </div>
      {detailOpen && (
        <div className="history-tool-body">
          <Suspense fallback={<Loading />}>
            <HistoryToolDetail projectId={projectId} entryId={entryId} callId={tool.id} />
          </Suspense>
        </div>
      )}
    </div>
  );
}
