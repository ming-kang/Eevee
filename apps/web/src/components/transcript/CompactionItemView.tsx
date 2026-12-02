import { ChevronRightIcon } from "@earendil-works/elanor-icons-react";
import type { TicketId } from "@eevee/protocol";
import { type ReactNode, useMemo, useState } from "react";
import { useI18n } from "../../lib/i18n.ts";
import {
  type DisplayItem,
  type MemoryRowKind,
  type ParsedMemoryRow,
  parseCompactionSummary,
} from "../../lib/transcript.ts";
import { Markdown } from "../Markdown.tsx";
import { ToolCopyIconButton } from "./tools/ToolBodyFrame.tsx";

function highlightQueryTerms(text: string, terms: readonly string[] | undefined): ReactNode {
  if (!terms || terms.length === 0 || !text) return text;
  const escaped = terms
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.length === 0) return text;
  let re: RegExp;
  try {
    re = new RegExp(`(${escaped.join("|")})`, "gi");
  } catch {
    return text;
  }
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let matchIndex = 0;
  let match = re.exec(text);
  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    parts.push(
      <mark key={`mh:${match.index}:${matchIndex++}`} className="ev-tool-grep-mark">
        {token}
      </mark>,
    );
    lastIndex = match.index + token.length;
    if (token.length === 0) re.lastIndex += 1;
    match = re.exec(text);
  }
  if (parts.length === 0) return text;
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts;
}

export function MemoryRoleBadge({ kind }: { readonly kind: MemoryRowKind }) {
  const { t } = useI18n();
  const label =
    kind === "user"
      ? t("memory.forest.kind.user")
      : kind === "assistant"
        ? t("memory.forest.kind.assistant")
        : t("memory.forest.kind.tool");
  return (
    <span className="ev-memory-kind-badge" data-kind={kind}>
      {label}
    </span>
  );
}

function isRowExpandable(row: ParsedMemoryRow): boolean {
  return (
    Boolean(row.toolCalls && row.toolCalls.length > 0) ||
    row.fullText.length > 140 ||
    row.fullText.includes("\n")
  );
}

export function MemoryRowsList({
  rows,
  highlightTerms,
  scrollable = false,
}: {
  readonly rows: readonly ParsedMemoryRow[];
  readonly highlightTerms?: readonly string[];
  readonly scrollable?: boolean;
}) {
  const { t } = useI18n();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());

  const toggleRow = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="ev-compaction-forest" data-scrollable={scrollable ? "true" : undefined}>
      {rows.map((row) => {
        const isMerged = (row.size ?? 1) > 1;
        const expandable = isRowExpandable(row);
        const isExpanded = expandable && expandedIds.has(row.id);

        const rowInner = (
          <>
            <span className="ev-compaction-forest-badges">
              {row.span && (
                <span
                  className="ev-forest-span-badge ev-mono"
                  data-merged={isMerged ? "true" : undefined}
                >
                  {row.span}
                </span>
              )}
              {isMerged && row.size !== undefined ? (
                <span className="ev-memory-kind-badge" data-kind="merged">
                  {t("memory.forest.leafCount", { n: row.size })}
                </span>
              ) : row.kind ? (
                <MemoryRoleBadge kind={row.kind} />
              ) : null}
            </span>
            <span className="ev-compaction-forest-body">
              <span
                className="ev-compaction-forest-text"
                data-clamped={expandable && !isExpanded ? "true" : undefined}
                data-pending={row.pending ? "true" : undefined}
              >
                {row.toolName && (
                  <span
                    className="ev-compaction-tool-tag ev-mono"
                    data-error={row.toolError ? "true" : undefined}
                  >
                    {row.toolName}
                  </span>
                )}
                {row.timestamp && (
                  <span className="ev-compaction-row-time ev-mono">{row.timestamp}</span>
                )}
                {isExpanded ? (
                  highlightQueryTerms(row.fullText, highlightTerms)
                ) : (
                  <>
                    {row.summaryText && highlightQueryTerms(row.summaryText, highlightTerms)}
                    {row.toolCalls && row.toolCalls.length > 0 && (
                      <span className="ev-compaction-calls">
                        {row.toolCalls.map((call) => (
                          <span
                            key={`${row.id}:call:${call}`}
                            className="ev-compaction-call-chip ev-mono"
                          >
                            → {call}
                          </span>
                        ))}
                      </span>
                    )}
                    {!row.summaryText && (!row.toolCalls || row.toolCalls.length === 0) && (
                      <span className="ev-compaction-row-muted">
                        {row.pending ? t("memory.forest.pendingNode") : row.fullText}
                      </span>
                    )}
                  </>
                )}
              </span>
            </span>
          </>
        );

        if (expandable) {
          return (
            <button
              key={row.id}
              type="button"
              className="ev-compaction-forest-row interactive"
              data-expanded={isExpanded ? "true" : undefined}
              aria-expanded={isExpanded}
              onClick={() => toggleRow(row.id)}
            >
              {rowInner}
            </button>
          );
        }

        return (
          <div key={row.id} className="ev-compaction-forest-row">
            {rowInner}
          </div>
        );
      })}
    </div>
  );
}

export function CompactionItemView({
  item,
  setRootRef,
  onInspectTicket,
}: {
  readonly item: Extract<DisplayItem, { kind: "compaction" }>;
  readonly setRootRef: (el: HTMLElement | null) => void;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  const parsed = useMemo(
    () => (item.summary ? parseCompactionSummary(item.summary) : undefined),
    [item.summary],
  );

  const forest = parsed?.forest;
  const pillLabel = forest
    ? `${t("transcript.compaction.marker")} · ${t("transcript.compaction.forestSummary", { count: forest.rows.length })}`
    : t("transcript.compaction.marker");

  return (
    <div ref={setRootRef} className="ev-compact-wrap" data-item-key={item.key}>
      <div className="ev-compact-divider">
        {item.summary ? (
          <button
            type="button"
            className="ev-compact-pill"
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
          >
            <span>{pillLabel}</span>
            <ChevronRightIcon width={13} height={13} className="ev-compact-pill-chev" />
          </button>
        ) : (
          <span className="ev-compact-pill static">{pillLabel}</span>
        )}
      </div>

      {item.summary && parsed && open && (
        <div className="ev-tool-surface ev-compact-surface">
          <div className="ev-tool-surface-head">
            <div className="ev-tool-surface-head-left">
              <span className="ev-tool-path-full">
                {forest
                  ? t("transcript.compaction.forestSummary", { count: forest.rows.length })
                  : t("transcript.compaction.marker")}
              </span>
              {forest && forest.totalMessages > forest.rows.length && (
                <span className="ev-tool-lang-tag ev-num">
                  {t("memory.forest.leafCount", { n: forest.totalMessages })}
                </span>
              )}
            </div>
            <div className="ev-tool-surface-head-right">
              <ToolCopyIconButton text={item.summary} />
            </div>
          </div>

          {forest ? (
            <>
              <MemoryRowsList rows={forest.rows} scrollable />
              {parsed.trailingText && (
                <div className="ev-compact-trailing">
                  <Markdown compact text={parsed.trailingText} onInspectTicket={onInspectTicket} />
                </div>
              )}
            </>
          ) : (
            <div className="ev-tool-md-pad">
              <Markdown compact text={parsed.raw} onInspectTicket={onInspectTicket} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
