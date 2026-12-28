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
import {
  ArrowUpRight,
  Bookmark,
  Check,
  ChevronRight,
  Image as ImageIcon,
  Link,
} from "lucide-react";
import { Suspense, useEffect, useState } from "react";
import { api } from "./api.ts";
import { toProblem } from "./error-messages.ts";
import { HistoryToolDetail } from "./history-tool-detail.tsx";
import {
  canLink,
  type HistoryTurnGroup,
  historyBodyText,
  historyContext,
  keyedRows,
  type MarkDraft,
  treeFocus,
  treeRowKey,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { MatchedText } from "./matched-text.tsx";
import type { MessageFocus } from "./quote.ts";
import { formatMessageTime } from "./transcript.ts";
import { ErrorLine, Loading } from "./ui.tsx";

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

type SharedEntryProps = {
  projectId: ProjectId;
  conversationId: number;
  mode: TreeQuery["mode"];
  queryText: string;
  draft?: MarkDraft;
  openToolDetails: ReadonlySet<string>;
  onToggleToolDetail: (row: TreeRow, callId: string) => void;
  onSelect: (row: TreeRow) => void;
  onEdit: (row: TreeRow) => void;
  onLink: (row: TreeRow) => void;
  openTicket: (id: TicketId, workerId?: WorkerId) => void;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
};

export function HistoryTurnItem({
  turn,
  selectedKey,
  ...shared
}: {
  turn: HistoryTurnGroup;
  selectedKey?: string;
} & SharedEntryProps) {
  return (
    <li className="history-turn">
      {keyedRows(turn.users).map(({ row, key }) => (
        <EntryBody
          key={key}
          {...shared}
          row={row}
          part="lead"
          active={treeRowKey(row) === selectedKey}
          showSource={turn.users.length > 1}
        />
      ))}
      {keyedRows(turn.replies).map(({ row, key }) => (
        <EntryBody
          key={key}
          {...shared}
          row={row}
          part="reply"
          active={treeRowKey(row) === selectedKey}
          showSource={turn.users.length === 0}
        />
      ))}
    </li>
  );
}

export function HistoryRow({
  row,
  active,
  ...shared
}: {
  row: TreeRow;
  active: boolean;
} & SharedEntryProps) {
  return (
    <li className="history-row">
      <EntryBody {...shared} row={row} part="flat" active={active} showSource />
    </li>
  );
}

function EntryBody({
  projectId,
  row,
  part,
  active,
  showSource,
  conversationId,
  mode,
  queryText,
  draft,
  openToolDetails,
  onToggleToolDetail,
  onSelect,
  onEdit,
  onLink,
  openTicket,
  openMessage,
}: SharedEntryProps & {
  row: TreeRow;
  part: "lead" | "reply" | "flat";
  active: boolean;
  showSource: boolean;
}) {
  const { t } = useI18n();
  const { entryId, source, marks, tools = [] } = row;
  const mine = marks.some((mark) => mark.author === "user");
  const link = draft && isHistoryMessage(row) && draft.target.entryId !== entryId;
  const linked = draft?.references.includes(entryId);
  const markLabel = t(mine ? "Edit mark" : marks.length ? "View mark" : "Mark message");
  const context = historyContext(row, mode, queryText);
  const [expanded, setExpanded] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const text = historyBodyText(row);
  const imageCount = row.imageCount ?? 0;
  const marksLead = mode === "marked" && marks.some((mark) => mark.text || mark.references.length);
  const showMarks =
    marksLead ||
    (marks.length > 0 && (expanded || context.marks || draft?.target.entryId === entryId));
  const pureQuote = !text && !imageCount && !!row.quote;
  const showQuote = !pureQuote && !!row.quote && (expanded || context.quote || !text);
  const ticketId = row.ticketId;

  const metaContent = (
    <>
      <time className="history-time" dateTime={new Date(row.at).toISOString()}>
        {formatMessageTime(row.at)}
      </time>
      {showSource && (
        <span className="history-source">
          {t(sources[source])}
          {row.workerId ? ` · ${row.workerId}` : ""}
        </span>
      )}
      {!showSource && row.workerId && <span className="history-ref-id">{row.workerId}</span>}
      {imageCount > 0 && text && (
        <span
          className="history-images"
          role="img"
          aria-label={t("{count} images", { count: imageCount })}
          title={t("{count} images", { count: imageCount })}
        >
          <ImageIcon aria-hidden="true" />
          {imageCount}
        </span>
      )}
    </>
  );
  const sideActions = (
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
      {!draft && isHistoryMessage(row) && (
        <button
          type="button"
          className="icon history-mark-button"
          data-marked={marks.length > 0 || undefined}
          title={markLabel}
          aria-label={markLabel}
          onClick={() => onEdit(row)}
        >
          <Bookmark fill={mine ? "currentColor" : "none"} />
        </button>
      )}
      {!draft && tools.length === 0 && (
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
  );
  const mainButton = (text || imageCount > 0 || pureQuote) && (
    <button
      type="button"
      className="history-main"
      onClick={() => (draft ? onLink(row) : setExpanded(!expanded))}
      onFocus={() => onSelect(row)}
      aria-current={active || undefined}
      aria-expanded={draft ? undefined : expanded}
      aria-pressed={link ? linked : undefined}
      disabled={!!draft && !canLink(draft, row)}
    >
      {link && (
        <span className="history-check" aria-hidden="true">
          {linked ? <Check /> : <Link />}
        </span>
      )}
      {text ? (
        <span className="history-text">
          <MatchedText text={text} query={queryText} />
        </span>
      ) : imageCount > 0 ? (
        <span className="history-image-pill">
          <ImageIcon aria-hidden="true" />
          <span>{t("{count} images", { count: imageCount })}</span>
        </span>
      ) : (
        <span className="history-quote history-quote-inline">
          <MatchedText text={row.quote ?? ""} query={queryText} />
        </span>
      )}
    </button>
  );

  return (
    <div
      className="history-entry"
      data-part={part}
      data-record={mode === "all" || undefined}
      data-expanded={expanded || undefined}
      data-active={active || undefined}
      data-linking={link ? linked : undefined}
      data-entry-id={entryId}
      data-row-key={treeRowKey(row)}
    >
      {part === "reply" ? (
        <div className="history-reply-line">
          <div className="history-reply-meta">{metaContent}</div>
          {mainButton}
          {sideActions}
        </div>
      ) : (
        <div className="history-meta-line">
          {metaContent}
          {sideActions}
        </div>
      )}
      {marksLead && (
        <MarksBlock marks={marks} queryText={queryText} openMessage={openMessage} lead />
      )}
      {part !== "reply" && mainButton}
      {row.quote && showQuote && (
        <blockquote className="history-quote">
          <MatchedText text={row.quote} query={queryText} />
        </blockquote>
      )}
      {!marksLead && showMarks && (
        <MarksBlock marks={marks} queryText={queryText} openMessage={openMessage} />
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
                onToggle={() => onToggleToolDetail(row, tool.id)}
                onOpenTranscript={() =>
                  openMessage(treeFocus({ ...row, toolCallId: tool.id }, conversationId))
                }
              />
            );
          })}
        </div>
      )}
      {expanded && !draft && (
        <div className="history-entry-actions">
          <button
            type="button"
            className="history-context-toggle"
            aria-expanded={contextOpen}
            onClick={() => setContextOpen(!contextOpen)}
          >
            {t("Surrounding context")}
          </button>
        </div>
      )}
      {expanded && contextOpen && (
        <HistoryContextPanel
          projectId={projectId}
          row={row}
          mode={mode}
          conversationId={conversationId}
          openMessage={openMessage}
        />
      )}
    </div>
  );
}

function MarksBlock({
  marks,
  queryText,
  openMessage,
  lead,
}: {
  marks: TreeRow["marks"];
  queryText: string;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
  lead?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="history-marks" data-lead={lead || undefined}>
      {marks.map((mark) => (
        <div className="history-mark" key={mark.author}>
          <Bookmark aria-hidden="true" />
          <div className="history-mark-body">
            <strong>{t(mark.author === "user" ? "You" : "Router")}</strong>
            {mark.text && (
              <p className="history-mark-text">
                <MatchedText text={mark.text} query={queryText} />
              </p>
            )}
            {mark.references.length > 0 && (
              <div className="history-mark-refs">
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
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function HistoryContextPanel({
  projectId,
  row,
  mode,
  conversationId,
  openMessage,
}: {
  projectId: ProjectId;
  row: TreeRow;
  mode: TreeQuery["mode"];
  conversationId: number;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
}) {
  const { t } = useI18n();
  const scope: TreeQuery["mode"] = mode === "all" ? "all" : "dialogue";
  const [state, setState] = useState<{ rows?: TreeRow[]; problem?: ReturnType<typeof toProblem> }>(
    {},
  );
  useEffect(() => {
    const controller = new AbortController();
    setState({});
    api
      .getRouterTree(projectId, { mode: scope, around: row.entryId, limit: 12 }, controller.signal)
      .then(
        (page) => {
          if (!controller.signal.aborted) setState({ rows: page.rows });
        },
        (error) => {
          if (!controller.signal.aborted) setState({ problem: toProblem(error) });
        },
      );
    return () => controller.abort();
  }, [projectId, row.entryId, scope]);

  if (state.problem) return <ErrorLine message={state.problem} />;
  if (!state.rows) return <Loading />;
  return (
    <ol className="history-context">
      {state.rows.map((item) => {
        const summary =
          historyBodyText(item) ||
          item.tools?.map((tool) => tool.name).join(", ") ||
          t(sources[item.source]);
        return (
          <li key={treeRowKey(item)}>
            <button
              type="button"
              className="history-context-item"
              data-current={item.entryId === row.entryId || undefined}
              aria-current={item.entryId === row.entryId || undefined}
              title={t("Open in transcript")}
              onClick={() => openMessage(treeFocus(item, conversationId))}
            >
              <time dateTime={new Date(item.at).toISOString()}>{formatMessageTime(item.at)}</time>
              <span className="history-context-text">{summary}</span>
            </button>
          </li>
        );
      })}
    </ol>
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
