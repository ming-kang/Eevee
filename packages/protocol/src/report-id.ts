const REPORT_ID_PATTERN = /^R-([0-9]{5,})$/;

export function formatReportId(run: number): string {
  if (!Number.isSafeInteger(run) || run < 1) {
    throw new RangeError("Report run must be a positive safe integer");
  }
  return `R-${String(run).padStart(5, "0")}`;
}

export function parseReportId(id: string): number | undefined {
  const match = REPORT_ID_PATTERN.exec(id);
  if (match === null) return undefined;
  const digits = match[1];
  if (digits === undefined) return undefined;
  const run = Number(digits);
  if (!Number.isSafeInteger(run) || run < 1) return undefined;
  return formatReportId(run) === id ? run : undefined;
}
