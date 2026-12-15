import {
  parseNoticeData,
  type TicketReportNoticeData,
  ticketReportHeading,
  ticketReportParts,
} from "@eevee/protocol";

export type TicketReport = Pick<
  TicketReportNoticeData,
  "ticketId" | "run" | "status" | "title" | "specVersion" | "currentSpecVersion"
> & {
  body: string;
  edited: string[];
};

export function ticketReports(data: unknown, content: unknown): TicketReport[] {
  const notice = parseNoticeData(data);
  if (notice?.type !== "ticket_report" && notice?.type !== "ticket_reports") return [];
  const reports = notice.type === "ticket_report" ? [notice] : notice.reports;
  return ticketReportParts(reports, content).map(({ report, text }) => {
    const {
      ticketId,
      run,
      status,
      title,
      specVersion,
      currentSpecVersion,
      editedPaths = [],
    } = report;
    const heading = ticketReportHeading(report);
    let body = text.startsWith(heading) ? text.slice(heading.length) : text;
    if (editedPaths.length && (status === "review" || status === "blocked")) {
      const editedAt = body.lastIndexOf("\n\nEdited (edit/write): ");
      if (editedAt !== -1) body = body.slice(0, editedAt);
    }
    return {
      ticketId,
      run,
      status,
      title,
      ...(specVersion === undefined ? {} : { specVersion }),
      ...(currentSpecVersion === undefined ? {} : { currentSpecVersion }),
      body: status === "stopped" ? "" : body.trim(),
      edited: editedPaths,
    };
  });
}
