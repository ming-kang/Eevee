import { type GenuiFence, genuiFence, mayHoldGenui } from "@eevee/genui";
import { parseEeveeRef as parseRef, plainText, type RouterFileSource } from "@eevee/protocol";
import { Marked, type Token, type Tokens } from "marked";
import { parseEeveeRef, type RichCardItem, type RichImageItem } from "./eevee-links.ts";
import { isPlaceholderImageUrl } from "./preview.ts";

type CardSegment =
  | { readonly key: string; readonly kind: "cards"; readonly items: readonly RichCardItem[] }
  | { readonly key: string; readonly kind: "images"; readonly items: readonly RichImageItem[] };

type GenuiSegment = Readonly<GenuiFence> & {
  readonly key: string;
  readonly kind: "genui";
  readonly index: number;
};
export type MarkdownSegment =
  | { readonly key: string; readonly kind: "markdown"; readonly raw: string }
  | CardSegment
  | GenuiSegment;

const SAFE_EXTERNAL_URL = /^https?:\/\//i;
const lexer = new Marked({ gfm: true });
const RICH = /eevee:|https?:\/\/|\]\(/i;
const DEFINITION = /^\s*\[[^\]]+\]:/m;

const label = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");

function definitionsFor(
  raw: string,
  links: Readonly<Record<string, { href: string | null; title?: string | null }>>,
) {
  if (!raw.includes("[")) return "";
  const used = new Set(
    [...raw.matchAll(/\[((?:\\.|[^[\]\\])+)\]/g)].map(([, text = ""]) => label(text)),
  );
  const lines = Object.entries(links)
    .filter(([name]) => used.has(name))
    .map(([name, { href, title }]) => {
      const quoted = title ? ` "${title.replace(/["\\]/g, "\\$&")}"` : "";
      return `[${name}]: <${(href ?? "").replaceAll(">", "%3E")}>${quoted}\n`;
    });
  return lines.length ? `${lines.join("")}\n` : "";
}

function isWhitespaceToken(token: Token): boolean {
  return token.type === "br" || (token.type === "text" && !token.text.trim());
}

function classifyStandaloneParagraph(
  token: Tokens.Paragraph,
  offset: number,
  routerSource?: RouterFileSource,
): CardSegment | undefined {
  const children = token.tokens;
  if (!children?.length) return undefined;
  const significant = children.filter((child) => !isWhitespaceToken(child));
  if (!significant.length) return undefined;

  if (significant.every((child): child is Tokens.Image => child.type === "image")) {
    const counts = new Map<string, number>();
    const items: RichImageItem[] = [];
    for (const child of significant) {
      if (isPlaceholderImageUrl(child.href)) return undefined;
      const ref = parseEeveeRef(child.href, routerSource);
      if (ref?.kind !== "file") return undefined;
      const seen = counts.get(child.href) ?? 0;
      counts.set(child.href, seen + 1);
      items.push({ key: `${child.href}#${seen}`, href: child.href, alt: child.text.trim(), ref });
    }
    return { key: `images:${offset}`, kind: "images", items };
  }

  if (significant.every((child): child is Tokens.Link => child.type === "link")) {
    const counts = new Map<string, number>();
    const items: RichCardItem[] = [];
    for (const child of significant) {
      const seen = counts.get(child.href) ?? 0;
      counts.set(child.href, seen + 1);
      const key = `${child.href}#${seen}`;
      const ref = parseEeveeRef(child.href, routerSource);
      if (ref?.kind === "message") return undefined;
      const label = plainText(child.text) || child.text.trim();
      if (ref) {
        items.push({ key, kind: "eevee", href: child.href, label: label || child.href, ref });
        continue;
      }
      if (SAFE_EXTERNAL_URL.test(child.href) && label && label !== child.href.trim()) {
        items.push({ key, kind: "external", href: child.href, label });
        continue;
      }
      return undefined;
    }
    return { key: `cards:${offset}`, kind: "cards", items };
  }

  return undefined;
}

export function segmentMarkdown(
  source: string,
  {
    genui,
    onImage,
    routerSource,
  }: { genui: boolean; onImage?: (href: string) => void; routerSource?: RouterFileSource },
): readonly MarkdownSegment[] {
  const cleaned = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const whole = [{ key: "md:0", kind: "markdown", raw: cleaned }] as const;
  const activeGenui = genui && mayHoldGenui(cleaned);
  if (!activeGenui && !RICH.test(cleaned)) return whole;

  const tokens = lexer.lexer(cleaned);
  if (onImage && cleaned.includes("![")) {
    lexer.walkTokens(tokens, (token) => {
      if (
        token.type === "image" &&
        parseRef(token.href)?.kind === "file" &&
        !isPlaceholderImageUrl(token.href)
      )
        onImage(token.href);
    });
  }
  const defined = Object.keys(tokens.links).length > 0;
  if (!activeGenui && (defined || DEFINITION.test(cleaned))) return whole;

  const lead = cleaned.length - cleaned.trimStart().length;
  const segments: MarkdownSegment[] = [];
  let prose = "";
  let proseOffset = 0;
  let offset = 0;
  let blocks = 0;

  function flushProse() {
    if (prose.trim()) {
      const definitions = defined && blocks ? definitionsFor(prose, tokens.links) : "";
      segments.push({ key: `md:${proseOffset}`, kind: "markdown", raw: definitions + prose });
    }
    prose = "";
  }

  for (const token of tokens) {
    const at = Math.max(0, offset - lead);
    offset += token.raw.length;
    const fence = activeGenui ? genuiFence(token) : undefined;
    const card =
      token.type === "paragraph" && !defined
        ? classifyStandaloneParagraph(token as Tokens.Paragraph, at, routerSource)
        : undefined;
    if (fence) {
      const index = blocks;
      blocks += 1;
      flushProse();
      segments.push({ key: `genui:${index}`, kind: "genui", index, ...fence });
    } else if (card) {
      flushProse();
      segments.push(card);
    } else if (prose || token.type !== "space" || !segments.length) {
      if (!prose) proseOffset = at;
      prose += token.raw;
    }
  }
  flushProse();
  return segments.length > 1 || segments[0]?.kind !== "markdown" ? segments : whole;
}
