import { type EeveeRef, parseEeveeRef, TicketId, ticketMentions } from "@eevee/protocol";
import { Marked } from "marked";

const markdown = new Marked({ gfm: true });
const userMarkdown = new Marked({
  gfm: true,
  extensions: [
    {
      name: "userReference",
      level: "block",
      start(source) {
        const index = source.search(/\n<(?:ticket|file) /);
        return index < 0 ? undefined : index + 1;
      },
      tokenizer(source) {
        const match = /^<(ticket|file) ([^\n>]+)>[\s\S]*?<\/\1>[ \t]*(?:\n|$)/.exec(source);
        if (!match) return undefined;
        const ticketId =
          match[1] === "ticket" ? /(?:^|\s)id="([^"]+)"/.exec(match[2] ?? "")?.[1] : undefined;
        return { type: "userReference", raw: match[0], ticketId };
      },
    },
  ],
});

export function extractMarkdownRefs(
  source: string,
  role: "assistant" | "user" = "assistant",
): EeveeRef[] {
  const user = role === "user";
  if (
    !source.includes("eevee:") &&
    !source.includes("@t-") &&
    !(user && source.includes("<ticket "))
  )
    return [];
  const lexer = user ? userMarkdown : markdown;
  const refs: EeveeRef[] = [];
  lexer.walkTokens(lexer.lexer(source), (token) => {
    if (token.type === "userReference" && TicketId.is(token.ticketId)) {
      refs.push({ kind: "ticket", ticketId: token.ticketId });
    } else if (token.type === "text" && !token.tokens) {
      for (const { ticketId } of ticketMentions(token.text))
        refs.push({ kind: "ticket", ticketId });
    } else if (token.type === "link" || token.type === "image") {
      // A label like @t-1 may refer to a different project in the link destination.
      token.tokens = [];
      const ref = parseEeveeRef(token.href);
      if (ref && (token.type === "link" || ref.kind === "file")) refs.push(ref);
    }
  });
  return refs;
}
