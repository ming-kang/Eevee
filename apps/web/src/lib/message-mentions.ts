import {
  followsMessagePath,
  formatEeveeRef,
  messageCodeReader,
  TicketId,
  workspaceMentions,
} from "@eevee/protocol";

const tickets =
  /(?<=^|[\s\p{Script=Han}，。；：、！？（「【(])[@＠](t-\d+)(?![\w/-]|\.[\p{L}\p{N}_])/gu;

export function messageMentions(text: string) {
  const items = workspaceMentions(text).map(({ start, end, workspace, path }) => ({
    start,
    end,
    href: formatEeveeRef({ kind: "file", workspace, path }),
  }));
  if (!/[@＠]t-/.test(text)) return items;
  const inCode = messageCodeReader(text);
  for (const match of text.matchAll(tickets)) {
    const start = match.index;
    const ticketId = match[1];
    if (!TicketId.is(ticketId) || inCode(start) || followsMessagePath(text, start)) continue;
    items.push({
      start,
      end: start + match[0].length,
      href: formatEeveeRef({ kind: "ticket", ticketId }),
    });
  }
  return items.sort((a, b) => a.start - b.start);
}
