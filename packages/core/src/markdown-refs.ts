import { blockImages, fileLinks, replyFences } from "@eevee/genui";
import {
  bareWorkspaceLink,
  type EeveeRef,
  isProjectImage,
  parseEeveeRef,
  TicketId,
  ticketMentions,
} from "@eevee/protocol";
import { Marked, type Token, type TokenizerExtension } from "marked";

const fileMention: TokenizerExtension = {
  name: "workspaceLink",
  level: "inline",
  start: (source) => source.indexOf("eevee:file/"),
  tokenizer(source) {
    if (this.lexer.state.inLink || this.lexer.state.inRawBlock) return;
    const raw = bareWorkspaceLink(source);
    if (raw) return { type: "link", raw, text: raw, href: raw, tokens: [] };
  },
};

const markdown = new Marked({ gfm: true, extensions: [fileMention] });
const userMarkdown = new Marked({
  gfm: true,
  extensions: [
    fileMention,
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

/** Files named by literal links in a reply's `genui` blocks. */
export const extractBlockFileRefs = (source: string): EeveeRef[] =>
  replyFences(source).flatMap(({ code }) =>
    fileLinks(code).flatMap((href) => parseEeveeRef(href) ?? []),
  );

/** Images a reply shows or may come to show, even when it was stopped. */
export function extractImageRefs(source: string): EeveeRef[] {
  const links = replyFences(source).flatMap(blockImages);
  for (const image of markdownImages(source)) links.push(image.src);
  return links.flatMap((href) => parseEeveeRef(href) ?? []);
}

function markdownImages(source: string) {
  const images: { src: string; alt: string }[] = [];
  if (source.includes("!["))
    markdown.walkTokens(markdown.lexer(source), (token) => {
      if (token.type === "image") images.push({ src: token.href, alt: token.text });
    });
  return images;
}

export function historyImages(source: string) {
  return markdownImages(source).filter(({ src }) => isProjectImage(src));
}

function skipLabelRefs(link: { tokens?: Token[] }): void {
  link.tokens = [];
}

export function extractMarkdownRefs(
  source: string,
  role: "assistant" | "user" = "assistant",
): EeveeRef[] {
  const user = role === "user";
  if (!/\]\(|\]:|@t-|<eevee:|eevee:file\//.test(source) && !(user && source.includes("<ticket ")))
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
      skipLabelRefs(token);
      const ref = parseEeveeRef(token.href);
      if (ref && (token.type === "link" || ref.kind === "file")) refs.push(ref);
    }
  });
  return refs;
}
