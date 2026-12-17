import {
  createContext,
  type MouseEvent,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type BoardSelection, ticketLink } from "./board.ts";
import { useI18n } from "./i18n.tsx";
import type { Translate } from "./i18n-core.ts";
import {
  hasFencedCode,
  hasMathSyntax,
  isHighlighterReady,
  isKatexReady,
  loadHighlighter,
  loadKatex,
  renderMarkdown,
  renderMarkdownIncremental,
  type StreamingMarkdownState,
  subscribeHighlighter,
  subscribeKatex,
} from "./render-markdown.ts";
import { showToast } from "./toast.tsx";

const frontmatterLead = /^\uFEFF?---[ \t]*\r?\n/;
let frontmatterParser:
  | ((source: string) => { body: string; metadata: [string, string][] })
  | undefined;
let frontmatterPromise: Promise<void> | undefined;

function loadFrontmatter(): Promise<void> {
  if (frontmatterParser) return Promise.resolve();
  if (!frontmatterPromise) {
    frontmatterPromise = import("./frontmatter.ts")
      .then(({ parseFrontmatter }) => {
        frontmatterParser = parseFrontmatter;
      })
      .catch(() => {
        frontmatterPromise = undefined;
      });
  }
  return frontmatterPromise;
}

async function handleCodeAction(event: MouseEvent<HTMLDivElement>, t: Translate) {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>("button[data-code-action]");
  const fence = button?.closest(".fenced-code");
  if (!button || !fence) return;
  if (button.dataset.codeAction === "expand") {
    const collapsed = fence.getAttribute("data-collapsed") !== "true";
    fence.setAttribute("data-collapsed", String(collapsed));
    button.setAttribute("aria-expanded", String(!collapsed));
    button.textContent = collapsed
      ? t("Show {count} more lines", { count: Number(button.dataset.hiddenLines) })
      : t("Collapse");
    if (collapsed) fence.scrollIntoView({ block: "nearest" });
    return;
  }
  if (button.dataset.codeAction === "wrap") {
    const wrapped = fence.classList.toggle("is-wrapped");
    button.setAttribute("aria-pressed", String(wrapped));
    return;
  }
  const code = fence.querySelector("pre code")?.textContent;
  if (code === undefined || code === null) return;
  try {
    await navigator.clipboard.writeText(code);
    button.textContent = `✓ ${t("Copied")}`;
    showToast("Code copied");
  } catch {
    button.textContent = t("Copy failed");
    showToast("Copy failed");
  }
  button.setAttribute("aria-label", button.textContent);
  window.setTimeout(() => {
    button.textContent = t("Copy");
    button.setAttribute("aria-label", t("Copy code"));
  }, 1500);
}

export const TicketNavigation = createContext<((selection: BoardSelection) => void) | undefined>(
  undefined,
);
export const Markdown = memo(function Markdown({
  source,
  resolveImage,
  streaming = false,
}: {
  source: string;
  resolveImage?: ((href: string) => string | undefined) | undefined;
  streaming?: boolean;
}) {
  const { locale, t } = useI18n();
  const needsMath = hasMathSyntax(source);
  const needsCode = hasFencedCode(source);
  const katexReady = useSyncExternalStore(subscribeKatex, isKatexReady);
  const hlReady = useSyncExternalStore(subscribeHighlighter, isHighlighterReady);
  const streamState = useRef<StreamingMarkdownState | undefined>(undefined);

  useEffect(() => {
    if (needsMath && !katexReady) void loadKatex();
  }, [needsMath, katexReady]);

  useEffect(() => {
    if (needsCode && !hlReady) void loadHighlighter();
  }, [needsCode, hlReady]);

  const activeMath = needsMath && katexReady;
  const activeCode = needsCode && hlReady;

  const html = useMemo(() => {
    void activeMath;
    void activeCode;
    if (streaming) {
      const next = renderMarkdownIncremental(source, locale, streamState.current, resolveImage);
      streamState.current = next.state;
      return { __html: next.html };
    }
    streamState.current = undefined;
    return { __html: renderMarkdown(source, locale, resolveImage) };
  }, [source, locale, resolveImage, streaming, activeMath, activeCode]);

  const openTicket = useContext(TicketNavigation);
  const onClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.target instanceof Element) {
        const link = event.target.closest<HTMLButtonElement>("button[data-ticket-link]");
        const selection = link && ticketLink(link.dataset.ticketLink ?? "");
        if (selection && openTicket) {
          openTicket(selection);
          return;
        }
      }
      void handleCodeAction(event, t);
    },
    [t, openTicket],
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: delegates native button activation.
    <div
      className="markdown"
      data-streaming={streaming || undefined}
      onClick={onClick}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our restricted Markdown renderer.
      dangerouslySetInnerHTML={html}
    />
  );
});

export const DocumentMarkdown = memo(function DocumentMarkdown({
  source,
  resolveImage,
}: {
  source: string;
  resolveImage?: (href: string) => string | undefined;
}) {
  const maybeFrontmatter = frontmatterLead.test(source);
  const [parserReady, setParserReady] = useState(() => frontmatterParser !== undefined);

  useEffect(() => {
    if (!maybeFrontmatter || parserReady) return;
    let active = true;
    void loadFrontmatter().then(() => {
      if (active && frontmatterParser) setParserReady(true);
    });
    return () => {
      active = false;
    };
  }, [maybeFrontmatter, parserReady]);

  const { metadata, body } = useMemo(() => {
    if (!maybeFrontmatter || !parserReady || !frontmatterParser) {
      return { metadata: [] as [string, string][], body: source };
    }
    return frontmatterParser(source);
  }, [source, maybeFrontmatter, parserReady]);

  return (
    <>
      {metadata.length > 0 && (
        <dl className="markdown-metadata">
          {metadata.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <Markdown source={body} resolveImage={resolveImage} />
    </>
  );
});
