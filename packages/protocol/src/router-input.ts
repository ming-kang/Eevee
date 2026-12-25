import { ROUTER_MESSAGE_PREFIX } from "./schemas/conversation-docs.ts";

export const ASSIGNMENT_HEADING = "[Assignment]\n";

const TICKET_BRIEF = /^<ticket [^\n>]*>\n[\s\S]*?\n<\/ticket>(?:\n+|$)/;

export function stripRouterInputFraming(content: string): string {
  const text = content.startsWith(ROUTER_MESSAGE_PREFIX)
    ? content.slice(ROUTER_MESSAGE_PREFIX.length)
    : content;
  const brief = TICKET_BRIEF.exec(text)?.[0] ?? "";
  let body = text.slice(brief.length);
  if (body.startsWith(ASSIGNMENT_HEADING)) body = body.slice(ASSIGNMENT_HEADING.length);
  return brief + body;
}

export function routerInputText(content: string): string {
  return stripRouterInputFraming(content).replace(TICKET_BRIEF, "").trim();
}
