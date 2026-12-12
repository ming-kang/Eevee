export type InboxNotice =
  | { status: "answered"; kind: "question"; pairs: { question: string; answer: string }[] }
  | { status: "answered"; kind: "review" | "failure"; subject: string; response: string }
  | { status: "dismissed"; kind: string };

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
