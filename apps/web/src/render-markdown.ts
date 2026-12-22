import { Marked, type MarkedExtension, Renderer, type Token, type Tokens } from "marked";
import { drawingOf, drawingsVersion, isClosedFence } from "./diagrams.ts";
import { type Locale, translate } from "./i18n-core.ts";
import { documentMarkdown } from "./markdown-focus.ts";
import { isPlaceholderImageUrl } from "./preview.ts";
import { bodyStart, type DocumentView, sourceSelection } from "./preview-focus.ts";

type LowlightInstance = ReturnType<typeof import("lowlight")["createLowlight"]>;
type HighlightNodes = ReturnType<LowlightInstance["highlight"]>["children"];
type KatexRender = typeof import("katex")["default"]["renderToString"];

const escapeMap: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => escapeMap[char] ?? char);

const CACHE_LIMIT = 256;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V) {
  if (map.size >= CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

let highlighter: LowlightInstance | undefined;
let highlighterPromise: Promise<void> | undefined;
const highlighterListeners = new Set<() => void>();

export const isHighlighterReady = () => highlighter !== undefined;
export const hasFencedCode = (source: string) => /(?:^|\n)[ \t]*(?:```|~~~)/.test(source);

export function subscribeHighlighter(listener: () => void) {
  highlighterListeners.add(listener);
  return () => {
    highlighterListeners.delete(listener);
  };
}

export function loadHighlighter(): Promise<void> {
  if (highlighter) return Promise.resolve();
  if (!highlighterPromise) {
    highlighterPromise = import("lowlight")
      .then(({ common, createLowlight }) => {
        highlighter = createLowlight(common);
        for (const listener of highlighterListeners) listener();
      })
      .catch(() => {
        highlighterPromise = undefined;
      });
  }
  return highlighterPromise;
}

let katexRender: KatexRender | undefined;
let katexPromise: Promise<void> | undefined;
const katexListeners = new Set<() => void>();

export const isKatexReady = () => katexRender !== undefined;
export const hasMathSyntax = (source: string) => /\$|\\\(|\\\[/.test(source);

export function subscribeKatex(listener: () => void) {
  katexListeners.add(listener);
  return () => {
    katexListeners.delete(listener);
  };
}

export function loadKatex(): Promise<void> {
  if (katexRender) return Promise.resolve();
  if (!katexPromise) {
    const loadCss =
      typeof document !== "undefined" ? import("katex/dist/katex.min.css") : Promise.resolve();
    const copyTex =
      typeof document !== "undefined" ? import("katex/contrib/copy-tex") : Promise.resolve();
    katexPromise = Promise.all([import("katex"), loadCss, copyTex])
      .then(([mod]) => {
        katexRender = mod.default.renderToString;
        for (const listener of katexListeners) listener();
      })
      .catch(() => {
        katexPromise = undefined;
      });
  }
  return katexPromise;
}

const highlightCache = new Map<string, string>();
const katexCache = new Map<string, string>();

function renderHastNodes(nodes: HighlightNodes, out: string[]) {
  for (const node of nodes) {
    if (node.type === "text") {
      out.push(escapeHtml(node.value));
    } else if (node.type === "element") {
      const classes = node.properties.className;
      out.push('<span class="', escapeHtml(Array.isArray(classes) ? classes.join(" ") : ""), '">');
      renderHastNodes(node.children as HighlightNodes, out);
      out.push("</span>");
    }
  }
}

function highlightCode(text: string, language?: string) {
  if (!language || !highlighter?.registered(language)) return escapeHtml(text);
  const cacheKey = `${language}\0${text}`;
  const cached = highlightCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const tree = highlighter.highlight(language, text);
  const out: string[] = [];
  renderHastNodes(tree.children, out);
  const html = out.join("");
  setBounded(highlightCache, cacheKey, html);
  return html;
}

const inlineMath = /^(?:\$([^\s$](?:\\[^\n]|[^$\\\n])*?)(?<!\s)\$(?![\d$])|\\\(([^\n]+?)\\\))/;
const displayMath = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/;

function math(
  level: "inline" | "block",
  pattern: RegExp,
): NonNullable<MarkedExtension["extensions"]>[number] {
  const displayMode = level === "block";
  return {
    name: `${level}Math`,
    level,
    start: (source) => source.search(level === "inline" ? /\$|\\\(/ : /(?:^|\n)(?=\$\$|\\\[)/),
    tokenizer(source) {
      const result = pattern.exec(source);
      const content = result?.[1] ?? result?.[2];
      if (content?.trim() && result) {
        return { type: `${level}Math`, raw: result[0], text: content.trim() };
      }
    },
    renderer(token) {
      if (!katexRender) {
        return displayMode
          ? `<div class="katex-display">${escapeHtml(token.text)}</div>`
          : `<span class="katex">${escapeHtml(token.text)}</span>`;
      }
      const cacheKey = `${displayMode ? "1" : "0"}\0${token.text}`;
      const cached = katexCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const html = katexRender(token.text, {
        displayMode,
        throwOnError: false,
        trust: false,
        maxExpand: 100,
      });
      setBounded(katexCache, cacheKey, html);
      return html;
    },
  };
}

const COPY_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const SHORT_CELL_CHARACTERS = 12;
const COLLAPSED_CODE_LINES = 20;
const MIN_HIDDEN_CODE_LINES = 6;

function collapsedCodeLines(text: string): number {
  const hidden = text.replace(/\n$/, "").split("\n").length - COLLAPSED_CODE_LINES;
  return hidden >= MIN_HIDDEN_CODE_LINES ? hidden : 0;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;

function cjkEmphasis(source: string, masked: string, before: string) {
  const [raw = "", marks = "", inside = ""] =
    /^(\*\*?)(?![\s*])((?:[^*\\]|\\[\s\S])*?[^\s*])\1(?!\*)/.exec(masked.slice(-source.length)) ??
    [];
  if (!raw || inside.includes("\n\n")) return undefined;
  const text = source.slice(marks.length, raw.length - marks.length);
  const after = source.slice(raw.length, raw.length + 2);
  const blockedOpening = CJK.test(before) && PUNCTUATION.test(text.slice(0, 1));
  const blockedClosing = CJK.test(after.slice(0, 1)) && PUNCTUATION.test(text.slice(-1));
  if (!blockedOpening && !blockedClosing) return undefined;
  return { type: marks.length === 2 ? "strong" : "em", raw: source.slice(0, raw.length), text };
}

import { type EeveeRef, formatFileRefLocation, parseEeveeRef } from "./eevee-links.ts";

export type MarkdownLinks = {
  readonly address: (ref: EeveeRef) => string;
  readonly resolve?: ((href: string) => string | undefined) | undefined;
};

let activeImageResolver: ((href: string) => string | undefined) | undefined;
let activeLinks: MarkdownLinks | undefined;

function createMarkdown(locale: Locale, attributes?: ReadonlyMap<Token, string>) {
  const renderer = new Renderer();
  if (attributes) {
    const listitem = renderer.listitem;
    renderer.listitem = function (item) {
      const html = listitem.call(this, item);
      return html.replace("<li>", `<li${attributes.get(item) ?? ""}>`);
    };
  }
  const renderTable = renderer.table;
  const copyTable = escapeHtml(translate(locale, "Copy table"));
  renderer.table = function (table) {
    return `<div class="markdown-table-frame"><div class="markdown-table">${renderTable.call(this, table)}</div><button type="button" class="table-copy" data-code-action="copy-table" title="${copyTable}" aria-label="${copyTable}">${COPY_ICON}</button></div>`;
  };
  const renderCell = renderer.tablecell;
  renderer.tablecell = function (cell) {
    const html = renderCell.call(this, cell);
    return cell.text.length <= SHORT_CELL_CHARACTERS
      ? html.replace(/^<(t[hd])/, '<$1 class="short-cell"')
      : html;
  };
  renderer.html = ({ text }) => escapeHtml(text);
  renderer.link = function ({ href, tokens }) {
    const label = this.parser
      .parseInline(tokens)
      .replace(/<button [^>]*data-code-action="image"[^>]*>(<img [^>]*>)<\/button>/g, "$1");
    if (href.startsWith("#") && href.length > 1)
      return `<a data-heading-link href="${escapeHtml(href)}">${label}</a>`;
    const target = activeLinks?.resolve?.(href) ?? href;
    const ref = parseEeveeRef(target);
    if (ref) {
      const address = activeLinks ? ` href="${escapeHtml(activeLinks.address(ref))}"` : "";
      const look =
        ref.kind === "file"
          ? `class="eevee-file-link" title="${escapeHtml(formatFileRefLocation(ref))}"`
          : 'class="ticket-link"';
      return `<a ${look} data-place-link="${escapeHtml(target)}"${address}>${label}</a>`;
    }
    return /^(https?:\/\/|mailto:)/i.test(href)
      ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
  };
  renderer.image = ({ href, text }) => {
    if (
      isPlaceholderImageUrl(href) ||
      (/^eevee:/i.test(href) && parseEeveeRef(href)?.kind !== "file")
    )
      return escapeHtml(text);
    const src = /^https:\/\//i.test(href) ? href : activeImageResolver?.(href);
    return src
      ? `<button type="button" class="markdown-image" data-code-action="image" aria-label="${escapeHtml(translate(locale, "Preview {name}", { name: text || translate(locale, "Image") }))}"><img src="${escapeHtml(src)}" alt="${escapeHtml(text)}" loading="lazy" referrerpolicy="no-referrer"></button>`
      : escapeHtml(text);
  };
  const wrapAria = escapeHtml(translate(locale, "Wrap code"));
  const wrapText = escapeHtml(translate(locale, "Wrap"));
  const copyAria = escapeHtml(translate(locale, "Copy code"));
  const copyText = escapeHtml(translate(locale, "Copy"));
  const diagramName = escapeHtml(translate(locale, "Diagram"));
  const enlarge = escapeHtml(translate(locale, "Enlarge diagram"));
  const showSource = escapeHtml(translate(locale, "Source"));
  const undrawable = escapeHtml(translate(locale, "This diagram can’t be drawn"));
  function diagramParts(text: string) {
    const drawing = drawingOf(text);
    if (!drawing) return { state: "pending", tool: "", image: "" };
    if ("error" in drawing)
      return {
        state: "failed",
        tool: `<span class="fence-problem" title="${escapeHtml(drawing.error)}">${undrawable}</span>`,
        image: "",
      };
    return {
      state: "shown",
      tool: `<button type="button" class="transcript-action" data-code-action="diagram" aria-pressed="false">${showSource}</button>`,
      image: `<button type="button" class="diagram-image" data-code-action="image" data-name="diagram.svg" aria-label="${enlarge}"><img src="${escapeHtml(drawing.src)}" alt="${diagramName}"></button>`,
    };
  }
  renderer.code = ({ lang, text, raw }) => {
    const language = lang?.trim().split(/\s+/)[0];
    const diagram =
      language?.toLowerCase() === "mermaid" && isClosedFence(raw) ? diagramParts(text) : undefined;
    const hiddenLines = collapsedCodeLines(text);
    const expand = hiddenLines
      ? `<button type="button" class="fence-expand" data-code-action="expand" data-hidden-lines="${hiddenLines}" aria-expanded="false">${escapeHtml(translate(locale, "Show {count} more lines", { count: hiddenLines }))}</button>`
      : "";
    return `<div class="fenced-code"${hiddenLines ? ' data-collapsed="true"' : ""}${diagram ? ` data-diagram="${diagram.state}"` : ""}><div class="fence-toolbar">
      <span>${escapeHtml(language || "code")}</span>${diagram?.tool ?? ""}
      <button type="button" class="transcript-action" data-code-action="wrap" aria-pressed="false" aria-label="${wrapAria}">${wrapText}</button>
      <button type="button" class="transcript-action" data-code-action="copy" aria-label="${copyAria}" aria-live="polite">${copyText}</button>
    </div>${diagram?.image ?? ""}<pre><code>${highlightCode(text, language)}</code></pre>${expand}</div>`;
  };
  return new Marked(
    { renderer, gfm: true },
    {
      tokenizer: {
        emStrong(source, masked, before = "") {
          const found = cjkEmphasis(source, masked, before);
          return found
            ? ({ ...found, tokens: this.lexer.inlineTokens(found.text) } as Tokens.Strong)
            : false;
        },
      },
      extensions: [math("block", displayMath), math("inline", inlineMath)],
    },
  );
}

const markdown = { en: createMarkdown("en"), "zh-CN": createMarkdown("zh-CN") };

export const markdownTokens = (source: string) => markdown.en.lexer(source);

export function renderMarkdown(
  source: string,
  locale: Locale = "en",
  resolveImage?: (href: string) => string | undefined,
  document?: DocumentView,
  links?: MarkdownLinks,
): string {
  const prev = [activeImageResolver, activeLinks] as const;
  activeImageResolver = resolveImage;
  activeLinks = links;
  try {
    if (document) {
      const { focus } = document;
      const html = documentMarkdown((looks) => createMarkdown(locale, looks), source, document);
      if (html !== undefined || !focus) return html ?? "";
      const offset = bodyStart(document.source, source) - 1;
      const { before, selected, after } =
        focus.start <= offset
          ? sourceSelection(document.source, focus)
          : sourceSelection(source, { start: focus.start - offset, end: focus.end - offset });
      return `<pre class="preview-source">${escapeHtml(before)}<mark data-preview-focus>${escapeHtml(selected)}</mark>${escapeHtml(after)}</pre>`;
    }
    return markdown[locale].parse(source.replace(/^\uFEFF/, ""), { async: false });
  } finally {
    [activeImageResolver, activeLinks] = prev;
  }
}

export type StreamingMarkdownState = {
  locale: Locale;
  katexReady: boolean;
  hlReady: boolean;
  drawings: number;
  resolveImage?: (href: string) => string | undefined;
  links?: MarkdownLinks;
  lockedRaw: string;
  lockedHtml: string;
};

const refDefPattern = /^\s*\[[^\]]+\]:/m;

function canLockBeforeSpace(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.type === "list" || token.type === "blockquote" || token.type === "def") return false;
  if (token.type === "code" && token.codeBlockStyle === "indented") return false;
  return true;
}

export function renderMarkdownIncremental(
  source: string,
  locale: Locale,
  state: StreamingMarkdownState | undefined,
  resolveImage?: (href: string) => string | undefined,
  links?: MarkdownLinks,
): { html: string; state: StreamingMarkdownState } {
  source = source.replace(/^\uFEFF/, "");
  const katexReady = isKatexReady();
  const hlReady = isHighlighterReady();
  const drawings = drawingsVersion();
  const reusable =
    state &&
    state.locale === locale &&
    state.katexReady === katexReady &&
    state.hlReady === hlReady &&
    state.drawings === drawings &&
    state.resolveImage === resolveImage &&
    state.links === links &&
    source.startsWith(state.lockedRaw) &&
    !refDefPattern.test(source.slice(state.lockedRaw.length));

  const baseRaw = reusable ? state.lockedRaw : "";
  const baseHtml = reusable ? state.lockedHtml : "";
  const tail = baseRaw ? source.slice(baseRaw.length) : source;
  const md = markdown[locale];

  const prev = [activeImageResolver, activeLinks] as const;
  activeImageResolver = resolveImage;
  activeLinks = links;
  try {
    const tokens = md.lexer(tail);
    if (Object.keys(tokens.links).length > 0) {
      const html = baseRaw ? md.parse(source, { async: false }) : md.parser(tokens);
      return {
        html,
        state: {
          locale,
          katexReady,
          hlReady,
          drawings,
          resolveImage,
          links,
          lockedRaw: "",
          lockedHtml: "",
        },
      };
    }

    let lockEnd = 0;
    if (tokens.length >= 4) {
      for (let i = tokens.length - 3; i >= 1; i--) {
        if (tokens[i]?.type === "space" && canLockBeforeSpace(tokens[i - 1])) {
          lockEnd = i + 1;
          break;
        }
      }
    }

    if (lockEnd > 0) {
      const newlyLocked = tokens.slice(0, lockEnd);
      const liveTail = tokens.slice(lockEnd);
      let newlyLockedRaw = "";
      for (const token of newlyLocked) newlyLockedRaw += token.raw;
      const newlyLockedHtml = md.parser(newlyLocked);
      const lockedRaw = baseRaw + newlyLockedRaw;
      const lockedHtml = baseHtml + newlyLockedHtml;
      return {
        html: lockedHtml + md.parser(liveTail),
        state: {
          locale,
          katexReady,
          hlReady,
          drawings,
          resolveImage,
          links,
          lockedRaw,
          lockedHtml,
        },
      };
    }

    return {
      html: baseHtml + md.parser(tokens),
      state: {
        locale,
        katexReady,
        hlReady,
        drawings,
        resolveImage,
        links,
        lockedRaw: baseRaw,
        lockedHtml: baseHtml,
      },
    };
  } finally {
    [activeImageResolver, activeLinks] = prev;
  }
}
