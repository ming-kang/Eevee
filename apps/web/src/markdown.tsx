import {
  type MouseEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ticketLink } from "./board.ts";
import { extractRichBlocks, fastWorkspaceImageUrl, parseEeveeRef } from "./eevee-links.ts";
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
import { EeveeCardGroup, useRichMarkdown, WorkspaceImageGroup } from "./rich-markdown.tsx";
import { showToast } from "./toast.tsx";

export { type RichMarkdownEnv, RichMarkdownProvider } from "./rich-markdown.tsx";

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

const MarkdownChunk = memo(function MarkdownChunk({
  source,
  locale,
  resolveImage,
  activeMath,
  activeCode,
}: {
  source: string;
  locale: "en" | "zh-CN";
  resolveImage?: ((href: string) => string | undefined) | undefined;
  activeMath: boolean;
  activeCode: boolean;
}) {
  const html = useMemo(() => {
    void activeMath;
    void activeCode;
    return { __html: renderMarkdown(source, locale, resolveImage) };
  }, [source, locale, resolveImage, activeMath, activeCode]);
  // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our restricted Markdown renderer.
  return <div className="markdown-chunk" dangerouslySetInnerHTML={html} />;
});

export const Markdown = memo(function Markdown({
  source,
  resolveImage,
  streaming = false,
  richBlocks = true,
}: {
  source: string;
  resolveImage?: ((href: string) => string | undefined) | undefined;
  streaming?: boolean;
  richBlocks?: boolean;
}) {
  const { locale, t } = useI18n();
  const rich = useRichMarkdown();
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

  const effectiveImageResolver = useMemo(() => {
    if (resolveImage) return resolveImage;
    if (!rich || !richBlocks) return undefined;
    return (href: string) => {
      const ref = parseEeveeRef(href);
      if (ref?.kind !== "file") return undefined;
      return fastWorkspaceImageUrl(rich.projectId, rich.workspaces, ref)?.url;
    };
  }, [resolveImage, rich, richBlocks]);

  const segments = useMemo(
    () => (rich && richBlocks ? extractRichBlocks(source) : undefined),
    [rich, richBlocks, source],
  );
  const hasRichSegments =
    segments !== undefined && (segments.length > 1 || segments[0]?.kind !== "markdown");

  const html = useMemo(() => {
    if (hasRichSegments) {
      streamState.current = undefined;
      return undefined;
    }
    void activeMath;
    void activeCode;
    if (streaming) {
      const next = renderMarkdownIncremental(
        source,
        locale,
        streamState.current,
        effectiveImageResolver,
      );
      streamState.current = next.state;
      return { __html: next.html };
    }
    streamState.current = undefined;
    return { __html: renderMarkdown(source, locale, effectiveImageResolver) };
  }, [hasRichSegments, source, locale, effectiveImageResolver, streaming, activeMath, activeCode]);

  const onClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.target instanceof Element) {
        const ticketButton = event.target.closest<HTMLButtonElement>("button[data-ticket-link]");
        const selection = ticketButton && ticketLink(ticketButton.dataset.ticketLink ?? "");
        if (selection && rich) {
          rich.openBoardItem(selection);
          return;
        }
        const fileButton = event.target.closest<HTMLButtonElement>("button[data-eevee-file]");
        const ref = fileButton && parseEeveeRef(fileButton.dataset.eeveeFile ?? "");
        if (ref?.kind === "file" && rich) {
          rich.openFileRef(ref);
          return;
        }
      }
      void handleCodeAction(event, t);
    },
    [t, rich],
  );

  if (hasRichSegments && rich && segments) {
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: delegates native button activation.
      <div className="markdown" data-streaming={streaming || undefined} onClick={onClick}>
        {segments.map((segment) => {
          if (segment.kind === "cards") {
            return <EeveeCardGroup key={segment.key} items={segment.items} env={rich} />;
          }
          if (segment.kind === "images") {
            return <WorkspaceImageGroup key={segment.key} items={segment.items} env={rich} />;
          }
          return (
            <MarkdownChunk
              key={segment.key}
              source={segment.raw}
              locale={locale}
              resolveImage={effectiveImageResolver}
              activeMath={activeMath}
              activeCode={activeCode}
            />
          );
        })}
      </div>
    );
  }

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
      <Markdown source={body} resolveImage={resolveImage} richBlocks={false} />
    </>
  );
});
