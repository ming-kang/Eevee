import { ROUTER_MESSAGE_PREFIX } from "./schemas/conversation-docs.ts";

export const SPEC_CHANGED_NOTE =
  '[Ticket updated] Requirements or to-dos changed. Call ticket(action="read") without a section before continuing.';

export const INDEPENDENT_CHECK_NOTE =
  "[Independent check: peers' reports, transcripts and progress are hidden. Workspace files are still shared.]";

export const ASSIGNMENT_HEADING = "[Assignment]\n";

const TICKET_BRIEF = /^<ticket [^\n>]*>\n[\s\S]*?\n<\/ticket>(?:\n+|$)/;
const SPEC_VERSIONS = /^ \(spec v\d+ -> v\d+\)/;

export function specChangedNote(fromVersion?: number, toVersion?: number): string {
  if (fromVersion === undefined || toVersion === undefined || fromVersion === toVersion) {
    return SPEC_CHANGED_NOTE;
  }
  return `${SPEC_CHANGED_NOTE} (spec v${fromVersion} -> v${toVersion})`;
}

export function stripRouterInputFraming(content: string): string {
  let text = content.startsWith(ROUTER_MESSAGE_PREFIX)
    ? content.slice(ROUTER_MESSAGE_PREFIX.length)
    : content;
  if (text.startsWith(SPEC_CHANGED_NOTE)) {
    text = text.slice(SPEC_CHANGED_NOTE.length).replace(SPEC_VERSIONS, "").trimStart();
  }
  const brief = TICKET_BRIEF.exec(text)?.[0] ?? "";
  let body = text.slice(brief.length);
  if (body.startsWith(INDEPENDENT_CHECK_NOTE)) {
    body = body.slice(INDEPENDENT_CHECK_NOTE.length).trimStart();
  }
  if (body.startsWith(ASSIGNMENT_HEADING)) body = body.slice(ASSIGNMENT_HEADING.length);
  return brief + body;
}

export function routerInputText(content: string): string {
  return stripRouterInputFraming(content).replace(TICKET_BRIEF, "").trim();
}
