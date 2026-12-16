import type { InboxItem, NoticeData } from "@eevee/protocol";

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

export function inboxNoticeOf(notice: NoticeData | undefined): InboxNotice | undefined {
  if (notice?.type === "inbox_answered") {
    if (notice.kind === "question") {
      return {
        status: "answered",
        kind: notice.kind,
        pairs: notice.questions.map((question, index) => ({
          question,
          answer: notice.answers[index] ?? "",
        })),
      };
    }
    return {
      status: "answered",
      kind: notice.kind,
      subject: notice.subject,
      response: notice.response,
    };
  }
  if (notice?.type !== "inbox_dismissed") return undefined;
  const subject = notice.kind === "question" ? notice.questions.join("\n") : notice.subject;
  return {
    status: "dismissed",
    kind: notice.kind,
    subject,
  };
}
