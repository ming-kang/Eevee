import type { TicketReportNoticeData } from "@eevee/protocol";
import { ArrowRight, ChevronDown, FilePen } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { TicketNoticeResolver } from "./conversation.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import type { QuoteAnchor } from "./quote.ts";
import { earlierSpecVersion } from "./ticket-results-core.ts";

const COLLAPSED_MAX_PX = 144;
const EDITED_PREVIEW = 4;
const REPORT_STATUS_LABELS = {
  review: "Report ready",
  blocked: "Run blocked",
  failed: "Run failed",
  stopped: "Run stopped",
} as const;

function EditedFiles({
  paths,
  openFile,
}: {
  paths: readonly string[];
  openFile?: (anchor: QuoteAnchor) => void;
}) {
  const { t } = useI18n();
  const [showAll, setShowAll] = useState(false);
  const total = paths.length;
  const shown = showAll ? paths : paths.slice(0, EDITED_PREVIEW);
  const hidden = paths.length - shown.length;
  return (
    <div className="report-edited">
      <span className="report-edited-label">
        <FilePen aria-hidden="true" />
        {total === 1 ? t("Edited 1 file") : t("Edited {count} files", { count: total })}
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
  report: TicketReportNoticeData;
  openLabel?: string;
  time?: string;
  onOpen?: TicketNoticeResolver["open"];
  openFile?: (anchor: QuoteAnchor) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || !report.body) {
      setLong(false);
      return;
    }
    const measure = () => setLong(el.scrollHeight > COLLAPSED_MAX_PX);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [report.body]);
  const toggle = long ? () => setOpen(!open) : undefined;
  const earlierVersion = earlierSpecVersion(report.specVersion, report.currentSpecVersion);
  return (
    <article className="report-card" data-status={report.status}>
      <header className="notice-header">
        <span className="report-heading">
          <span className="report-title">{report.title}</span>
          <span className="ticket-status" data-status={report.status}>
            {t(REPORT_STATUS_LABELS[report.status])}
          </span>
        </span>
        <span className="notice-header-end">
          {onOpen && openLabel && (
            <button
              type="button"
              className="notice-header-action"
              onClick={() => onOpen(report.ticketId, report.run)}
            >
              {t("View run {run}", { run: report.run })} <ArrowRight />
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
      {earlierVersion !== undefined && (
        <p className="requirements-note">
          {t("Based on earlier requirements at delivery (v{version})", {
            version: earlierVersion,
          })}
        </p>
      )}
      {(report.body || report.editedPaths.length > 0) && (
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
              <div
                ref={bodyRef}
                className="notice-body"
                data-collapsed={(long && !open) || undefined}
              >
                <Markdown source={report.body} />
              </div>
            )}
            {report.editedPaths.length > 0 && (
              <EditedFiles paths={report.editedPaths} openFile={openFile} />
            )}
          </div>
        </div>
      )}
    </article>
  );
}

export function WorkerReportNotice({
  reports,
  time,
  labelFor,
  onOpen,
  openFile,
}: {
  reports: readonly TicketReportNoticeData[];
  time?: string;
  labelFor?: (ticketId: string) => string | undefined;
  onOpen?: TicketNoticeResolver["open"];
  openFile?: (anchor: QuoteAnchor) => void;
}) {
  return reports.map((report) => (
    <ReportCard
      key={`${report.ticketId}:${report.run}`}
      report={report}
      openLabel={labelFor?.(report.ticketId)}
      time={time}
      onOpen={onOpen}
      openFile={openFile}
    />
  ));
}
