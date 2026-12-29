import { isHistoryMessage, type ProjectId, type TreeRow } from "@eevee/protocol";
import { Bookmark, Check, ChevronRight, Image as ImageIcon, Link } from "lucide-react";
import { Suspense } from "react";
import { HistorySummaryDetail } from "./history-summary-detail.tsx";
import { HistoryText as MatchedText } from "./history-text-view.tsx";
import { HistoryToolDetail } from "./history-tool-detail.tsx";
import {
  canLink,
  type HistoryItem,
  type HistoryRequest,
  historyBodyText,
  historyContext,
  historyResult,
  type MarkDraft,
  treeFocus,
  treeRowKey,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import type { Quote } from "./quote.ts";
import { formatMessageTime } from "./transcript.ts";
import { Loading } from "./ui.tsx";

const sources = {
  user: "You",
  assistant: "Router",
  worker: "Worker",
  dispatch: "Dispatch",
  reply: "Worker reply",
  question: "Question answered",
  tool: "Tool",
  compaction: "Conversation summary",
  task: "Task",
} as const;

type Props = {
  projectId: ProjectId;
  conversationId: number;
  query: string;
  quote?: Quote;
  draft?: MarkDraft;
  detail?: HistoryRequest;
  autoLocate: boolean;
  onDetail: (request: HistoryRequest | undefined, button: HTMLElement) => void;
  onContext?: (request: HistoryRequest) => void;
  onEdit: (row: TreeRow) => void;
  onLink: (row: TreeRow) => void;
  openReference: (entryId: number) => void;
  openOriginal: (target: ReturnType<typeof treeFocus>) => void;
};

type RowProps = Props & { row: TreeRow };

function Time({ row }: { row: TreeRow }) {
  return <time dateTime={new Date(row.at).toISOString()}>{formatMessageTime(row.at)}</time>;
}

function Attribution({ row }: { row: TreeRow }) {
  const { t } = useI18n();
  return (
    <span className="history-source">
      {[t(sources[row.source]), row.workerId, row.ticketId].filter(Boolean).join(" · ")}
    </span>
  );
}

function LinkIndicator({ selected }: { selected: boolean }) {
  return (
    <span className="history-check" aria-hidden="true">
      {selected ? <Check /> : <Link />}
    </span>
  );
}

function Result({ row, query, draft, onLink, onContext }: RowProps) {
  const { t } = useI18n();
  const { target, snippet, tool } = historyResult(row, query);
  const selected = draft?.references.includes(row.entryId);
  return (
    <button
      type="button"
      className="history-result"
      data-history-action
      title={t("Surrounding context")}
      aria-pressed={selected}
      disabled={draft && !canLink(draft, row)}
      onClick={() => (draft ? onLink(row) : onContext?.(target))}
    >
      <span className="history-result-meta">
        <Attribution row={row} />
        {tool && (
          <span className="history-tool-name">
            <MatchedText text={tool.name} query={query} />
            {(row.tools?.length ?? 0) > 1 && ` +${(row.tools?.length ?? 1) - 1}`}
          </span>
        )}
        {!!row.marks.length && <Bookmark aria-label={t("Marked")} fill="currentColor" />}
        <Time row={row} />
        {draft && isHistoryMessage(row) && <LinkIndicator selected={!!selected} />}
      </span>
      <span className="history-snippet">
        <MatchedText
          text={
            snippet ||
            (row.imageCount
              ? t("{count} images", { count: row.imageCount })
              : t(sources[row.source]))
          }
          query={query}
        />
      </span>
    </button>
  );
}

function Message({
  row,
  query,
  draft,
  onLink,
  onEdit,
  onContext,
  openReference,
  openOriginal,
  conversationId,
}: RowProps) {
  const { t } = useI18n();
  const { entryId, imageCount = 0, marks } = row;
  const user = row.source === "user";
  const text = historyBodyText(row);
  const mine = marks.some((mark) => mark.author === "user");
  const markLabel = t(mine ? "Edit mark" : marks.length ? "View mark" : "Mark message");
  const location = t(onContext ? "Surrounding context" : "Open in transcript");
  const { quote, marks: showMarks } = historyContext(row, !onContext, query);
  const linking = draft && entryId !== draft.target.entryId;
  const linked = draft?.references.includes(entryId);
  return (
    <div className="history-main" data-linking={linking ? linked : undefined}>
      <div className="history-message-text">
        <div inert={!!draft}>
          {row.quote && (
            <blockquote className="history-quote" data-match={!onContext || quote || undefined}>
              <MatchedText text={row.quote} query={query} />
            </blockquote>
          )}
          {imageCount > 0 && (
            <span className="history-images">
              <ImageIcon aria-hidden="true" />
              {t("{count} images", { count: imageCount })}
            </span>
          )}
          {user ? (
            <span className="history-text">
              <MatchedText text={text} query={query} />
            </span>
          ) : (
            <Markdown source={text} richBlocks={false} />
          )}
        </div>
        {linking && (
          <button
            type="button"
            data-history-action
            className="history-link"
            aria-pressed={linked}
            aria-label={t("Link message {id}", { id: entryId })}
            disabled={!canLink(draft, row)}
            onClick={() => onLink(row)}
          >
            <LinkIndicator selected={!!linked} />
          </button>
        )}
      </div>
      <div className="history-meta">
        <button
          type="button"
          data-history-action
          disabled={!!draft}
          title={location}
          aria-label={location}
          onClick={() =>
            onContext
              ? onContext({ around: entryId })
              : openOriginal(treeFocus(row, conversationId))
          }
        >
          <Time row={row} />
          <ChevronRight aria-hidden="true" />
        </button>
        <button
          type="button"
          className="history-mark-button"
          data-marked={marks.length > 0 || undefined}
          title={markLabel}
          aria-label={markLabel}
          onClick={() => onEdit(row)}
        >
          <Bookmark fill={mine ? "currentColor" : "none"} aria-hidden="true" />
        </button>
      </div>
      {marks.map(
        (mark) =>
          (mark.text || mark.references.length > 0) && (
            <div className="history-mark" key={mark.author} data-revealed={showMarks || undefined}>
              {mark.author === "router" && <strong>Router</strong>}
              {mark.text && (
                <span>
                  <MatchedText text={mark.text} query={query} />
                </span>
              )}
              {mark.references.map((id) => (
                <button
                  key={id}
                  type="button"
                  disabled={!!draft}
                  aria-label={t("Open message {id}", { id })}
                  onClick={() => openReference(id)}
                >
                  m-{id}
                </button>
              ))}
            </div>
          ),
      )}
    </div>
  );
}

function Activity({
  row,
  query,
  onContext,
  onDetail,
  detail,
  draft,
  projectId,
  conversationId,
  quote,
}: RowProps) {
  const { t } = useI18n();
  const { target } = historyResult(row, query);
  const summary = row.source === "compaction";
  const expanded = summary
    ? detail?.summaryEntryId === row.entryId
    : detail?.rowKey === treeRowKey(row);
  const text = historyBodyText(row);
  return (
    <>
      <button
        type="button"
        className="history-activity"
        data-history-action
        disabled={!!draft}
        aria-expanded={onContext ? undefined : expanded}
        title={onContext ? t("Surrounding context") : undefined}
        onClick={(event) =>
          onContext
            ? onContext(target)
            : onDetail(expanded ? undefined : target, event.currentTarget)
        }
      >
        <ChevronRight aria-hidden="true" />
        <Attribution row={row} />
        {!expanded && <span className="history-brief">{text}</span>}
        <Time row={row} />
      </button>
      {expanded &&
        (summary ? (
          <Suspense fallback={<Loading />}>
            <HistorySummaryDetail
              projectId={projectId}
              conversationId={conversationId}
              entryId={row.entryId}
              query={query}
              quote={quote}
            />
          </Suspense>
        ) : (
          <div className="history-activity-body">
            <MatchedText text={row.preview} query={query} />
          </div>
        ))}
    </>
  );
}

function Work({
  item,
  query,
  detail,
  autoLocate,
  draft,
  onDetail,
  projectId,
  conversationId,
  quote,
  onContext,
  openOriginal,
}: Props & { item: Extract<HistoryItem, { kind: "work" }> }) {
  const { t } = useI18n();
  const { calls } = item;
  const selected = calls.find(
    ({ row, tool }) => detail?.around === row.entryId && detail.toolCallId === tool.id,
  );
  const open = !!selected || detail?.rowKey === item.key;
  const group = { rowKey: item.key };
  return (
    <>
      <button
        type="button"
        className="history-work-toggle"
        data-history-action
        disabled={!!draft}
        aria-expanded={open}
        onClick={(event) => onDetail(open ? undefined : group, event.currentTarget)}
      >
        <ChevronRight aria-hidden="true" />
        {t("{count} tool calls", { count: calls.length })}
      </button>
      {open && (
        <div className="history-calls">
          {calls.map((call) => {
            const { row, tool } = call;
            const expanded = selected === call;
            const original = treeFocus(row, conversationId, tool);
            return (
              <div key={`${row.entryId}:${tool.id}`} className="history-tool-item">
                <button
                  type="button"
                  className="history-tool-line"
                  disabled={!!draft}
                  data-entry-id={row.entryId}
                  data-call-id={tool.id}
                  aria-expanded={expanded}
                  title={t(expanded ? "Hide tool details" : "Show tool details")}
                  onClick={(event) =>
                    onDetail(
                      expanded ? group : { around: row.entryId, toolCallId: tool.id },
                      event.currentTarget,
                    )
                  }
                >
                  <ChevronRight aria-hidden="true" />
                  <span className="history-tool-name">
                    <MatchedText text={tool.name || t("Tool")} query={query} />
                  </span>
                  {!expanded && (
                    <span className="history-brief">
                      <MatchedText text={tool.preview} query={query} />
                    </span>
                  )}
                </button>
                {expanded && (
                  <Suspense fallback={<Loading />}>
                    {original && onContext && (
                      <button
                        type="button"
                        className="history-original"
                        onClick={() => openOriginal(original)}
                      >
                        {t("Open tool in transcript")}
                      </button>
                    )}
                    <HistoryToolDetail
                      projectId={projectId}
                      conversationId={conversationId}
                      entryId={row.entryId}
                      callId={tool.id}
                      autoLocate={autoLocate}
                      quote={original ? quote : undefined}
                      query={query}
                    />
                  </Suspense>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

export function HistoryRow({
  item,
  active,
  onSelect,
  ...props
}: Props & { item: HistoryItem; active: boolean; onSelect: () => void }) {
  const row = item.row;
  return (
    <li
      className="history-entry"
      data-row-key={item.key}
      data-source={row.source}
      data-kind={item.kind}
      data-active={active || undefined}
      onFocus={onSelect}
    >
      {item.kind === "result" && <Result {...props} row={row} />}
      {item.kind === "message" && <Message {...props} row={row} />}
      {item.kind === "activity" && <Activity {...props} row={row} />}
      {item.kind === "work" && <Work {...props} item={item} />}
    </li>
  );
}
