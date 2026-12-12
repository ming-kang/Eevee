import type { TicketSummary } from "@eevee/protocol";
import { ArrowRight, ChevronDown, FilePen } from "lucide-react";
import { type ReactNode, useState } from "react";
import { TicketStatusChip } from "./board-shared.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import type { QuoteAnchor } from "./quote.ts";
import { type TicketReport, ticketReports } from "./ticket-report.ts";
import type { TicketReportMeta } from "./transcript.ts";

const LONG_REPORT_CHARS = 320;
const EDITED_PREVIEW = 4;
const TICKET_STATUSES = new Set<string>([
  "draft",
  "running",
  "review",
  "blocked",
  "stopped",
  "failed",
  "done",
]);

function EditedFiles({
  paths,
  more,
  openFile,
}: {
  paths: readonly string[];
  more: number;
  openFile?: (anchor: QuoteAnchor) => void;
}) {
  const { t } = useI18n();
  const [showAll, setShowAll] = useState(false);
  const total = paths.length + more;
  const shown = showAll ? paths : paths.slice(0, EDITED_PREVIEW);
  const hidden = paths.length - shown.length;
  return (
    <div className="report-edited">
      <span className="report-edited-label">
        <FilePen aria-hidden="true" />
        {total === 1 ? "Edited 1 file" : `Edited ${total} files`}
      </span>
      <ul>
        {shown.map((path) => {
          const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
          const name = path.slice(slash + 1);
          const folder = slash === -1 ? "" : path.slice(0, slash);
          return (
            <li key={path}>
              <button
                type="button"
                title={path}
                disabled={!openFile}
                onClick={() => openFile?.({ kind: "file", path })}
              >
                <span>{name}</span>
                {folder && <span className="report-edited-folder">{folder}</span>}
              </button>
            </li>
          );
        })}
        {hidden > 0 && (
          <li>
            <button type="button" className="report-edited-more" onClick={() => setShowAll(true)}>
              {t("Show {count} more", { count: hidden })}
            </button>
          </li>
        )}
        {showAll && more > 0 && (
          <li className="report-edited-more">{t("+{count} more", { count: more })}</li>
        )}
      </ul>
    </div>
  );
}

function ReportCard({
  report,
  openLabel,
  time,
  onOpen,
  openFile,
}: {
  report: TicketReport;
  openLabel?: string;
  time?: string;
  onOpen?: (ticketId: string) => void;
  openFile?: (anchor: QuoteAnchor) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const long = report.body.length > LONG_REPORT_CHARS;
  const toggle = long ? () => setOpen(!open) : undefined;
  return (
    <article className="report-card" data-status={report.status}>
      <header className="notice-header">
        <span className="report-heading">
          <span className="report-title">{report.title ?? report.ticketId}</span>
          {TICKET_STATUSES.has(report.status) && (
            <TicketStatusChip status={report.status as TicketSummary["status"]} />
          )}
        </span>
        <span className="notice-header-end">
          {onOpen && openLabel && (
            <button
              type="button"
              className="notice-header-action"
              onClick={() => onOpen(report.ticketId)}
            >
              {openLabel} <ArrowRight />
            </button>
          )}
          {long && (
            <button
              type="button"
              className="footer-icon-action notice-collapse"
              aria-expanded={open}
              aria-label={t(open ? "Collapse" : "Expand")}
              onClick={toggle}
            >
              <ChevronDown />
            </button>
          )}
          {time && (
            <span className="row-time tabular-nums" aria-hidden="true">
              {time}
            </span>
          )}
        </span>
      </header>
      {(report.body || report.edited.length > 0) && (
        <div className="notice-content">
          <div
            className="notice-rail"
            role="presentation"
            aria-hidden="true"
            data-collapsible={long || undefined}
            onClick={toggle}
          >
            <div className="notice-rail-line" />
          </div>
          <div className="report-main">
            {report.body && (
              <div className="notice-body" data-collapsed={(long && !open) || undefined}>
                <Markdown source={report.body} />
              </div>
            )}
            {report.edited.length > 0 && (
              <EditedFiles paths={report.edited} more={report.moreEdited} openFile={openFile} />
            )}
          </div>
        </div>
      )}
    </article>
  );
}

export function WorkerReportNotice({
  text,
  meta,
  time,
  labelFor,
  onOpen,
  openFile,
  fallback,
}: {
  text: string;
  meta?: readonly TicketReportMeta[];
  time?: string;
  labelFor?: (ticketId: string) => string | undefined;
  onOpen?: (ticketId: string) => void;
  openFile?: (anchor: QuoteAnchor) => void;
  fallback: ReactNode;
}) {
  const reports = ticketReports(text, meta);
  if (reports.length === 0) return fallback;
  return reports.map((report) => (
    <ReportCard
      key={`${report.ticketId}:${report.status}`}
      report={report}
      openLabel={labelFor?.(report.ticketId)}
      time={time}
      onOpen={onOpen}
      openFile={openFile}
    />
  ));
}
