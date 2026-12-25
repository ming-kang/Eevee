import type { StoredTicket, StoredWorker } from "./docs.ts";

const MAX_EDITED_BYTES = 1024;
const EDITED_PREFIX = "Edited (edit/write): ";
const EDITED_PREFIX_BYTES = Buffer.byteLength(EDITED_PREFIX);
const NOTICE_BODY_CHARS = 16_000;

export function formatEditedPaths(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  const included: string[] = [];
  let includedBytes = EDITED_PREFIX_BYTES;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i] as string;
    const singleLine = path.replace(/[\r\n]/g, (value) => JSON.stringify(value).slice(1, -1));
    const singleLineBytes = Buffer.byteLength(singleLine);
    const sepBytes = included.length > 0 ? 2 : 0;
    const count = paths.length - included.length - 1;
    const suffixBytes = count > 0 ? Buffer.byteLength(` (+${count} more)`) : 0;
    if (includedBytes + sepBytes + singleLineBytes + suffixBytes > MAX_EDITED_BYTES) break;
    included.push(singleLine);
    includedBytes += sepBytes + singleLineBytes;
  }
  const remaining = paths.length - included.length;
  const suffix = remaining === 0 ? "" : `${included.length === 0 ? "" : " "}(+${remaining} more)`;
  return EDITED_PREFIX + included.join(", ") + suffix;
}

export function clipWorkerReportBody(body: string): string {
  if (body.length <= NOTICE_BODY_CHARS) return body;
  const omitted = body.length - NOTICE_BODY_CHARS;
  return `${body.slice(0, NOTICE_BODY_CHARS)}\n\n[+${omitted} more characters omitted; open the reply link for the full text]`;
}

export function failureNoticeBody(reason: string, detail?: string): string {
  const text = detail === undefined ? reason : `${reason} (${detail})`;
  return text.replace(/\s+/g, " ").slice(0, 800);
}

export function ticketLabel(ticket: StoredTicket, worker: StoredWorker): string {
  const first = ticket.content.trim().split("\n")[0]?.replace(/^#\s*/, "").trim();
  return `${worker.title ? `${worker.title} · ` : ""}${first || ticket.id}`;
}
