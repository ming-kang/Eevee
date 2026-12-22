import type { ProjectId } from "@eevee/protocol";
import {
  type MouseEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { addressOf } from "./address.ts";
import {
  directWorkspaceImage,
  extractRichBlocks,
  parseEeveeRef,
  resolveWorkspaceImage,
  retainWorkspaceImages,
  type WorkspaceImage,
  type WorkspaceImageSnapshot,
  type WorkspaceImageSources,
} from "./eevee-links.ts";
import { anchorName, headingIndexFor } from "./heading-anchor.ts";
import { useI18n } from "./i18n.tsx";
import type { Translate } from "./i18n-core.ts";
import { opensElsewhere, pressOnSpace } from "./place-link.tsx";
import {
  bodyStart,
  type DocumentFocus,
  type PreviewRange,
  revealPreview,
} from "./preview-focus.ts";
import {
  hasFencedCode,
  hasMathSyntax,
  isHighlighterReady,
  isKatexReady,
  loadHighlighter,
  loadKatex,
  type MarkdownLinks,
  renderMarkdown,
  renderMarkdownIncremental,
  type StreamingMarkdownState,
  subscribeHighlighter,
  subscribeKatex,
} from "./render-markdown.ts";
import {
  EeveeCardGroup,
  type RichMarkdownEnv,
  useRichMarkdown,
  WorkspaceImageGroup,
} from "./rich-markdown.tsx";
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
  links,
  activeMath,
  activeCode,
}: {
  source: string;
  locale: "en" | "zh-CN";
  resolveImage?: ((href: string) => string | undefined) | undefined;
  links?: MarkdownLinks;
  activeMath: boolean;
  activeCode: boolean;
}) {
  const html = useMemo(() => {
    void activeMath;
    void activeCode;
    return { __html: renderMarkdown(source, locale, resolveImage, undefined, links) };
  }, [source, locale, resolveImage, links, activeMath, activeCode]);
  // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our restricted Markdown renderer.
  return <div className="markdown-chunk" dangerouslySetInnerHTML={html} />;
});

type StreamingImageSnapshot = WorkspaceImageSnapshot & { readonly source: string };
const streamingSnapshots = new Map<string, Set<StreamingImageSnapshot>>();

function retainFromStreaming(
  initial: WorkspaceImageSources,
  projectId: ProjectId | undefined,
  routerEntryId: number | undefined,
  source: string,
): WorkspaceImageSources {
  if (!projectId || routerEntryId === undefined) return initial;
  const snapshots = streamingSnapshots.get(projectId);
  if (!snapshots) return initial;
  let sources = initial;
  for (const snapshot of snapshots) {
    if (snapshot.source && source.startsWith(snapshot.source)) {
      sources = retainWorkspaceImages(sources, snapshot, { projectId, routerEntryId });
    }
  }
  return sources;
}

function useWorkspaceImages(
  source: string,
  env: RichMarkdownEnv | undefined,
  inline: boolean,
  routerEntryId?: number,
  streaming = false,
) {
  const { projectId, workspaces, resolveFile } = env ?? {};
  const { segments, imageKey } = useMemo(() => {
    if (!projectId) return { segments: undefined, imageKey: "[]" };
    const hrefs = new Set<string>();
    const segments = extractRichBlocks(
      source,
      inline ? (href) => hrefs.add(href) : undefined,
      routerEntryId,
    );
    if (!inline) {
      for (const segment of segments) {
        if (segment.kind === "images") for (const item of segment.items) hrefs.add(item.href);
      }
    }
    return { segments, imageKey: JSON.stringify([...hrefs]) };
  }, [projectId, source, inline, routerEntryId]);
  const images = useMemo(() => {
    const initial = new Map<string, WorkspaceImage | null | undefined>();
    const pending = new Map<string, () => Promise<WorkspaceImage | undefined>>();
    if (projectId && workspaces?.length && resolveFile) {
      for (const href of JSON.parse(imageKey) as string[]) {
        const ref = parseEeveeRef(href, routerEntryId);
        if (ref?.kind !== "file") continue;
        const image = directWorkspaceImage(projectId, workspaces, ref);
        initial.set(href, image ?? null);
        if (!image)
          pending.set(href, () => resolveWorkspaceImage(projectId, workspaces, ref, resolveFile));
      }
    }
    return { initial, pending };
  }, [imageKey, projectId, workspaces, resolveFile, routerEntryId]);
  const [display, setDisplay] = useState<{
    images: typeof images;
    projectId?: ProjectId;
    routerEntryId?: number;
    sources: WorkspaceImageSources;
  }>(() => ({
    images,
    projectId,
    routerEntryId,
    sources: retainFromStreaming(images.initial, projectId, routerEntryId, source),
  }));
  const currentDisplay =
    display.images === images
      ? display
      : {
          images,
          projectId,
          routerEntryId,
          sources: retainWorkspaceImages(images.initial, display, { projectId, routerEntryId }),
        };
  if (display !== currentDisplay) setDisplay(currentDisplay);
  useLayoutEffect(() => {
    if (!streaming || !projectId || routerEntryId !== undefined || !currentDisplay.sources.size)
      return;
    const snapshot: StreamingImageSnapshot = {
      projectId,
      routerEntryId: undefined,
      source,
      sources: currentDisplay.sources,
    };
    let set = streamingSnapshots.get(projectId);
    if (!set) {
      set = new Set();
      streamingSnapshots.set(projectId, set);
    }
    set.add(snapshot);
    return () => {
      set.delete(snapshot);
      if (set.size === 0) streamingSnapshots.delete(projectId);
    };
  }, [streaming, projectId, routerEntryId, source, currentDisplay.sources]);
  useEffect(() => {
    let active = true;
    for (const [href, load] of images.pending) {
      void load().then((image) => {
        if (!active) return;
        setDisplay((prev) =>
          prev.images === images
            ? { ...prev, sources: new Map(prev.sources).set(href, image) }
            : prev,
        );
      });
    }
    return () => {
      active = false;
    };
  }, [images]);
  return { segments, sources: currentDisplay.sources };
}

type HeadingJump = { readonly heading: string };

function revealHeading(document: Element, href: string) {
  const headings = Array.from(document.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"));
  const heading =
    headings[
      headingIndexFor(
        headings.map(({ textContent }) => textContent),
        href,
      )
    ];
  if (!heading) {
    showToast("Can’t find {message}", `#${anchorName(href)}`);
    return;
  }
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: "start" });
}

export const Markdown = memo(function Markdown({
  source,
  resolveImage,
  streaming = false,
  richBlocks = true,
  documentFocus,
  jump,
  routerEntryId,
  resolveLink,
}: {
  source: string;
  resolveImage?: ((href: string) => string | undefined) | undefined;
  resolveLink?: ((href: string) => string | undefined) | undefined;
  streaming?: boolean;
  richBlocks?: boolean;
  documentFocus?: DocumentFocus;
  jump?: HeadingJump;
  routerEntryId?: number;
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

  const { segments, sources } = useWorkspaceImages(
    source,
    richBlocks ? rich : undefined,
    !resolveImage,
    routerEntryId,
    streaming,
  );
  const projectId = rich?.projectId;
  const workspaces = rich?.workspaces;
  const links = useMemo<MarkdownLinks | undefined>(
    () =>
      projectId && {
        address: (ref) => addressOf(ref, projectId, workspaces),
        resolve: resolveLink,
      },
    [projectId, workspaces, resolveLink],
  );
  const richImages = richBlocks && !!rich;
  const effectiveImageResolver = useMemo(
    () => resolveImage ?? (richImages ? (href: string) => sources.get(href)?.url : undefined),
    [resolveImage, richImages, sources],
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
        links,
      );
      streamState.current = next.state;
      return { __html: next.html };
    }
    streamState.current = undefined;
    return {
      __html: renderMarkdown(source, locale, effectiveImageResolver, documentFocus, links),
    };
  }, [
    hasRichSegments,
    source,
    locale,
    effectiveImageResolver,
    links,
    streaming,
    activeMath,
    activeCode,
    documentFocus,
  ]);

  const documentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (documentFocus && html) revealPreview(documentRef.current);
  }, [documentFocus, html]);
  const jumped = useRef<HeadingJump>(undefined);
  const settled = activeMath === needsMath && activeCode === needsCode;
  useEffect(() => {
    if (!jump || !html || !settled || !documentRef.current || jumped.current === jump) return;
    jumped.current = jump;
    revealHeading(documentRef.current, `#${jump.heading}`);
  }, [jump, html, settled]);

  const onClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.target instanceof Element) {
        const jump = event.target
          .closest<HTMLElement>("a[data-heading-link]")
          ?.getAttribute("href");
        if (jump) {
          event.preventDefault();
          revealHeading(event.currentTarget, jump);
          return;
        }
        const href = event.target.closest<HTMLElement>("a[data-place-link]")?.dataset.placeLink;
        const ref = href && parseEeveeRef(href, routerEntryId);
        if (ref && rich) {
          if (opensElsewhere(event)) return;
          event.preventDefault();
          if (ref.kind === "message") rich.openMessageRef(ref);
          else if (ref.kind === "file") rich.openFileRef(ref);
          else rich.openBoardRef(ref);
          return;
        }
      }
      void handleCodeAction(event, t);
    },
    [t, rich, routerEntryId],
  );

  if (hasRichSegments && rich && segments) {
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: delegates native link and button activation.
      <div
        className="markdown"
        data-streaming={streaming || undefined}
        onClick={onClick}
        onKeyDown={pressOnSpace}
      >
        {segments.map((segment) => {
          if (segment.kind === "cards") {
            return <EeveeCardGroup key={segment.key} items={segment.items} env={rich} />;
          }
          if (segment.kind === "images") {
            return (
              <WorkspaceImageGroup
                key={segment.key}
                items={segment.items}
                sources={sources}
                env={rich}
              />
            );
          }
          return (
            <MarkdownChunk
              key={segment.key}
              source={segment.raw}
              locale={locale}
              resolveImage={effectiveImageResolver}
              links={links}
              activeMath={activeMath}
              activeCode={activeCode}
            />
          );
        })}
      </div>
    );
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: delegates native link and button activation.
    <div
      ref={documentRef}
      className="markdown"
      data-streaming={streaming || undefined}
      onClick={onClick}
      onKeyDown={pressOnSpace}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our restricted Markdown renderer.
      dangerouslySetInnerHTML={html}
    />
  );
});

export const DocumentMarkdown = memo(function DocumentMarkdown({
  source,
  focus,
  jump,
  resolveImage,
  resolveLink,
}: {
  source: string;
  resolveImage?: (href: string) => string | undefined;
  resolveLink?: (href: string) => string | undefined;
  focus?: PreviewRange;
  jump?: HeadingJump;
}) {
  const documentFocus = useMemo(() => focus && { ...focus, source }, [focus, source]);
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
      {metadata.length > 0 && (!focus || focus.start >= bodyStart(source, body)) && (
        <dl className="markdown-metadata">
          {metadata.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <Markdown
        documentFocus={documentFocus}
        jump={maybeFrontmatter && !parserReady ? undefined : jump}
        source={body}
        resolveImage={resolveImage}
        resolveLink={resolveLink}
        richBlocks={false}
      />
    </>
  );
});
