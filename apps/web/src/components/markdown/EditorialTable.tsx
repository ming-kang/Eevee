import { CheckIcon, ContentCopyIcon } from "@earendil-works/elanor-icons-react";
import { Table } from "@earendil-works/elanor-react";
import type { TicketId } from "@eevee/protocol";
import type { Tokens } from "marked";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n.ts";
import {
  classifyColumn,
  copyToClipboard,
  tableToCsv,
  tableToMarkdown,
} from "../../lib/markdown-utils.ts";
import { showToast } from "../../lib/toasts.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { renderInline } from "./inline.tsx";

export function EditorialTable({
  token,
  tableKey,
  onInspectTicket,
}: {
  readonly token: Tokens.Table;
  readonly tableKey: string;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [overflowRight, setOverflowRight] = useState(false);
  const [copiedMode, setCopiedMode] = useState<"csv" | "md" | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  const headerTexts = useMemo(() => token.header.map((c) => c.text), [token.header]);
  const rowTexts = useMemo(() => token.rows.map((row) => row.map((c) => c.text)), [token.rows]);
  const colKinds = useMemo(
    () => headerTexts.map((_, colIdx) => classifyColumn(rowTexts.map((r) => r[colIdx] ?? ""))),
    [headerTexts, rowTexts],
  );

  const updateOverflow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setOverflowRight(el.scrollWidth - el.scrollLeft - el.clientWidth > 6);
  }, []);

  useEffect(() => {
    updateOverflow();
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateOverflow]);

  const copyTable = useCallback(
    async (mode: "csv" | "md") => {
      const payload =
        mode === "csv"
          ? tableToCsv(headerTexts, rowTexts)
          : tableToMarkdown(headerTexts, rowTexts, token.align);
      const ok = await copyToClipboard(payload);
      if (!ok) return;
      setCopiedMode(mode);
      showToast(t("transcript.copied"));
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedMode(undefined), 1300);
    },
    [headerTexts, rowTexts, token.align, t],
  );

  const cellAlign = (colIdx: number): "start" | "center" | "end" => {
    const explicit = token.align[colIdx];
    if (explicit === "center") return "center";
    if (explicit === "right") return "end";
    if (explicit === "left") return "start";
    return colKinds[colIdx] === "number" ? "end" : "start";
  };

  const headerKeys = token.header.map((cell, idx) => `${tableKey}.th.${idx}.${cell.text}`);

  return (
    <div className="ev-table-wrap" data-overflow-right={overflowRight || undefined}>
      <div className="ev-table-tools">
        <EvTooltip content={t("transcript.tableCopyCsvTitle")} side="top">
          <button type="button" className="ev-table-copy-btn" onClick={() => copyTable("csv")}>
            {copiedMode === "csv" ? (
              <CheckIcon width={12} height={12} />
            ) : (
              <ContentCopyIcon width={12} height={12} />
            )}
            <span>{t("transcript.tableCopyCsv")}</span>
          </button>
        </EvTooltip>
        <EvTooltip content={t("transcript.tableCopyMdTitle")} side="top">
          <button type="button" className="ev-table-copy-btn" onClick={() => copyTable("md")}>
            {copiedMode === "md" ? (
              <CheckIcon width={12} height={12} />
            ) : (
              <ContentCopyIcon width={12} height={12} />
            )}
            <span>{t("transcript.tableCopyMd")}</span>
          </button>
        </EvTooltip>
      </div>

      <div ref={scrollRef} className="ev-table-scroll" onScroll={updateOverflow}>
        <Table.Container className="ev-editorial-table">
          <Table.Root>
            <Table.Head>
              <Table.Row>
                {token.header.map((cell, cellIdx) => {
                  const cellKey = headerKeys[cellIdx] ?? `${tableKey}.h.${cellIdx}`;
                  const kind = colKinds[cellIdx];
                  return (
                    <Table.HeaderCell
                      key={cellKey}
                      scope="col"
                      align={cellAlign(cellIdx)}
                      data-col-kind={kind}
                    >
                      {renderInline(cell.tokens, cellKey, onInspectTicket)}
                    </Table.HeaderCell>
                  );
                })}
              </Table.Row>
            </Table.Head>
            <Table.Body>
              {token.rows.map((row, rowIdx) => {
                const rowKey = `${tableKey}.tr.${rowIdx}.${row.map((c) => c.text).join("|")}`;
                return (
                  <Table.Row key={rowKey}>
                    {row.map((cell, cellIdx) => {
                      const cellKey = `${rowKey}.${headerKeys[cellIdx] ?? cellIdx}`;
                      const kind = colKinds[cellIdx];
                      return (
                        <Table.Cell
                          key={cellKey}
                          align={cellAlign(cellIdx)}
                          className={kind === "number" ? "ev-num" : undefined}
                          data-col-kind={kind}
                        >
                          {renderInline(cell.tokens, cellKey, onInspectTicket)}
                        </Table.Cell>
                      );
                    })}
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Root>
        </Table.Container>
      </div>
    </div>
  );
}
