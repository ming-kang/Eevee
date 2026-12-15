import type { InboxItem } from "@eevee/protocol";

export type InboxNotice =
  | { status: "answered"; kind: "question"; pairs: { question: string; answer: string }[] }
  | {
      status: "answered";
      kind: "review" | "failure";
      subject: string;
      response: string;
      detail?: string;
    }
  | { status: "dismissed"; kind: string; subject?: string; detail?: string };

export function resolvedNotice({ status, payload }: InboxItem): InboxNotice {
  if (payload.kind === "question") {
    if (status === "dismissed") {
      return {
        status,
        kind: payload.kind,
        subject: payload.items.map((item) => item.question).join("\n"),
      };
    }
    const pairs = payload.items.map(({ question }, i) => ({
      question,
      answer: payload.answers?.[i] ?? "",
    }));
    return { status: "answered", kind: "question", pairs };
  }
  const content = {
    kind: payload.kind,
    subject: payload.kind === "review" ? payload.summary : payload.message,
    ...(payload.kind === "failure" && payload.detail !== undefined
      ? { detail: payload.detail }
      : {}),
  };
  return status === "dismissed"
    ? { status, ...content }
    : { status: "answered", ...content, response: payload.response ?? "" };
}

const ITEM = String.raw`inbox item \S+(?: \([^)\n]*\))?`;
const ANSWERED = new RegExp(String.raw`^User answered ${ITEM}:\n([\s\S]+)$`);
const RESPONDED = new RegExp(
  String.raw`^User responded to (review|failure) ${ITEM}:\n(?:Summary|Failure): ([\s\S]*?)\nResponse: ([\s\S]*)$`,
);
const DISMISSED = new RegExp(String.raw`^User dismissed (\w+) ${ITEM}\.$`);
const PAIR = /(?:^|\n)\d+\. ([\s\S]*?)\n {3}Answer: ?([\s\S]*?)(?=\n\d+\. |$)/g;

export function parseInboxNotice(text: string): InboxNotice | undefined {
  const source = text.trim().replace(/\r\n/g, "\n");
  const dismissed = DISMISSED.exec(source);
  if (dismissed?.[1]) return { status: "dismissed", kind: dismissed[1] };
  const responded = RESPONDED.exec(source);
  if (responded?.[1] === "review" || responded?.[1] === "failure")
    return {
      status: "answered",
      kind: responded[1],
      subject: responded[2]?.trim() ?? "",
      response: responded[3]?.trim() ?? "",
    };
  const body = ANSWERED.exec(source)?.[1];
  if (!body) return undefined;
  const pairs = [...body.matchAll(PAIR)].map(([, question = "", answer = ""]) => ({
    question: question.trim(),
    answer: answer.trim(),
  }));
  return pairs.length ? { status: "answered", kind: "question", pairs } : undefined;
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
const strings = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;

export function inboxNoticeOf(data: unknown): InboxNotice | undefined {
  const { type, kind, questions, answers, subject, response } = record(data);
  if (typeof kind !== "string") return undefined;
  if (type === "inbox_dismissed") return { status: "dismissed", kind };
  if (type !== "inbox_answered") return undefined;
  if (kind === "question") {
    const asked = strings(questions);
    const given = strings(answers) ?? [];
    return asked
      ? {
          status: "answered",
          kind,
          pairs: asked.map((question, index) => ({ question, answer: given[index] ?? "" })),
        }
      : undefined;
  }
  if ((kind === "review" || kind === "failure") && typeof subject === "string")
    return {
      status: "answered",
      kind,
      subject,
      response: typeof response === "string" ? response : "",
    };
  return undefined;
}
