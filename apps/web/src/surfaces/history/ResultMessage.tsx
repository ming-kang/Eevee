import { isHistoryMessage, type TreeRow } from "@eevee/protocol";
import { ArrowUpRight, ChevronDown, ChevronUp } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { toolName } from "../../lib/tool-name.ts";
import { useQuery } from "../../lib/use-query.ts";
import { UserText } from "../../render/MarkdownLink.tsx";
import { useProjectRoute } from "../../router-store.ts";
import { Button, ErrorBanner, Spinner } from "../../ui/index.ts";
import { MarkedText } from "./Content.tsx";
import { HistoryMarkdown, HistoryMedia } from "./HistoryMedia.tsx";
import { previewParts, rowKey } from "./history.ts";
import { labels, useLabels } from "./labels.ts";
import { MarkButton, MarkNotes } from "./MarkButton.tsx";
import { MarkSlot } from "./MarkPanel.tsx";

type Props = {
  row: TreeRow;
  conversationId: number;
  terms: string[];
  single: boolean;
  promptVisible: boolean;
  gallery: boolean;
  time: Intl.DateTimeFormat;
  onLocate: () => void;
};

function Expanded({ row, onLocate }: { row: TreeRow; onLocate: () => void }) {
  const { projectId } = useProjectRoute();
  const t = useLabels();
  const { data, error, refresh, loading } = useQuery(
    `${projectId}:${row.entryId}`,
    true,
    async (signal) => {
      const page = await client.getRouterTree(
        projectId,
        { mode: "dialogue", around: row.entryId, limit: 1 },
        signal,
      );
      return page.rows.find((item) => item.entryId === row.entryId && item.source === row.source);
    },
  );
  if (error) return <ErrorBanner error={error} onRetry={refresh} />;
  if (loading) return <Spinner />;
  if (!data) return <ErrorBanner error={t.missing} onRetry={refresh} />;
  const text = data.text ?? data.preview;
  return (
    <div className="hs-expanded">
      {data.quote && <blockquote>{data.quote}</blockquote>}
      {row.source === "assistant" ? (
        <HistoryMarkdown
          entryId={row.entryId}
          projectId={projectId}
          text={text}
          onLocate={onLocate}
        />
      ) : (
        <UserText projectId={projectId} entryId={row.entryId} text={text || t.attachment} />
      )}
    </div>
  );
}

export function ResultMessage({
  row,
  conversationId,
  terms,
  single,
  promptVisible,
  gallery,
  time,
  onLocate,
}: Props) {
  const { projectId } = useProjectRoute();
  const locale = useLocale();
  const t = labels[locale];
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const preview = useRef<HTMLSpanElement>(null);
  const { body, quote } = previewParts(row, terms);
  const tool = row.tools?.[0];
  const role = t.sources[row.source];
  const isMessage = isHistoryMessage(row);
  const meta = single || !isMessage;
  const key = rowKey(row);
  useLayoutEffect(() => {
    const el = preview.current;
    if (!el || !isMessage || gallery || expanded) return;
    const measure = () => {
      if (el.clientWidth) setClipped(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, isMessage, gallery]);
  const media = (
    <HistoryMedia
      projectId={projectId}
      row={row}
      conversationId={conversationId}
      variant={gallery ? "gallery" : expanded ? "context" : "list"}
      onLocate={onLocate}
    />
  );
  const stamp = <time dateTime={new Date(row.at).toISOString()}>{time.format(row.at)}</time>;
  const markProps = { projectId, entryId: row.entryId, marks: row.marks };
  const button = isMessage && <MarkButton {...markProps} />;
  const slot = isMessage && <MarkSlot projectId={projectId} entryId={row.entryId} />;
  if (gallery)
    return (
      <>
        <div className="hs-photo" data-mark-entry={row.entryId}>
          {media}
          <div className="hs-photo-actions">
            {button}
            <button type="button" data-hs-result={key} className="hs-photo-link" onClick={onLocate}>
              <span>{role}</span>
              {stamp}
              <ArrowUpRight size={13} />
            </button>
          </div>
        </div>
        {slot}
      </>
    );
  const abbreviated = body.endsWith("…") && body !== row.preview;
  const expandable = isMessage && (expanded || row.hasMoreText || clipped || abbreviated);
  const prompt = !promptVisible && row.promptPreview;
  const emptyLabel = !meta && !expanded && !quote && !body;
  return (
    <div className="hs-item" data-mark-entry={row.entryId} data-source={row.source}>
      <div className="hs-entry">
        <button
          type="button"
          className="hs-result"
          data-hs-result={key}
          aria-label={
            emptyLabel ? (row.imageCount ? t.images(row.imageCount) : t.attachment) : undefined
          }
          onClick={onLocate}
        >
          {meta && (
            <span className="hs-meta">
              <strong>{role}</strong>
              {tool && !isMessage && <span>{toolName(tool.name, locale)}</span>}
              {prompt && (
                <span>
                  {t.replyTo}
                  {prompt}
                </span>
              )}
            </span>
          )}
          {!expanded && quote && (
            <span className="hs-extract hs-citation">
              <small>{t.citation}</small>
              <span>
                <MarkedText text={quote} terms={terms} />
              </span>
            </span>
          )}
          {!expanded && (
            <span ref={preview} className="hs-text">
              <MarkedText
                text={body || (!quote && !row.imageCount && !row.files?.length ? t.attachment : "")}
                terms={terms}
              />
            </span>
          )}
          {expanded && (
            <span className="hs-locate">
              {t.context} <ArrowUpRight size={13} />
            </span>
          )}
        </button>
        <span className="hs-side">{stamp}</span>
        <span className="hs-mark-slot">{button}</span>
      </div>
      {expandable && (
        <Button
          className="hs-expand"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t.collapse : t.expand}
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </Button>
      )}
      {expanded && <Expanded row={row} onLocate={onLocate} />}
      {media}
      {isMessage && <MarkNotes {...markProps} terms={terms} preview />}
      {slot}
    </div>
  );
}
