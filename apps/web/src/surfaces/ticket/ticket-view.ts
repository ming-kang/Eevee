import { type Annotation, QuestionId, type RouterQuestion, type TicketId } from "@eevee/protocol";

export function stripDuplicateHeading(markdown: string, title: string) {
  const heading = /^ {0,3}#[ \t]+([^\r\n]*)(?:\r?\n|$)/.exec(markdown);
  if (!title || !heading || heading[1]?.trim() !== title) return markdown;
  return markdown.slice(heading[0].length).replace(/^(?:[ \t]*\r?\n)+/, "");
}

export function pendingQuestions(questions: readonly RouterQuestion[], ticketId: TicketId) {
  return questions
    .filter((question) => question.ticketId === ticketId && question.status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt || QuestionId.number(a.id) - QuestionId.number(b.id));
}

export function formatTicketTime(ms: number) {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export type TicketSource = { ticketId: TicketId; title: string; revision: number };

export function ticketAnnotation(source: TicketSource, selection: string): Annotation | undefined {
  const excerpt = selection.trim();
  if (excerpt) return { source: { kind: "ticket", ...source }, excerpt };
}
