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
import { AttachmentPreview } from "./attachment-preview.tsx";
import { drawingsVersion, hasDiagram, requestDrawing, subscribeDrawings } from "./diagrams.ts";
import {
  directWorkspaceImage,
  parseEeveeRef,
  resolveWorkspaceImage,
  retainWorkspaceImages,
  type WorkspaceImage,
  type WorkspaceImageSnapshot,
  type WorkspaceImageSources,
} from "./eevee-links.ts";
import { effectiveAccess, type GenuiAccess, type GenuiMessage } from "./genui/access.ts";
import { GenuiBlock } from "./genui/block.tsx";
import { growNodes } from "./grow-nodes.ts";
import { anchorName, headingIndexFor } from "./heading-anchor.ts";
import { useI18n } from "./i18n.tsx";
import { markdownAction } from "./markdown-actions.ts";
import { opensElsewhere, pressOnSpace } from "./place-link.tsx";
import { bodyStart, type DocumentView, type PreviewRange, revealPreview } from "./preview-focus.ts";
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
  openEeveeRef,
  type RichMarkdownEnv,
  useRichMarkdown,
  WorkspaceImageGroup,
} from "./rich-markdown.tsx";
import { segmentMarkdown } from "./segment-markdown.ts";
import { useTheme } from "./theme.ts";
import { showError } from "./toast.ts";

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

type ChunkProps = {
  source: string;
  locale: "en" | "zh-CN";
  resolveImage?: ((href: string) => string | undefined) | undefined;
  links?: MarkdownLinks;
  activeMath: boolean;
  activeCode: boolean;
  drawings: number;
};

const LiveChunk = memo(function LiveChunk({
  source,
  locale,
  resolveImage,
  links,
  activeMath,
  activeCode,
  drawings,
}: ChunkProps) {
  const chunk = useRef<HTMLDivElement>(null);
  const shown = useRef<DocumentFragment>(undefined);
  const state = useRef<StreamingMarkdownState>(undefined);
  useLayoutEffect(() => {
    void activeMath;
    void activeCode;
    void drawings;
    const next = renderMarkdownIncremental(source, locale, state.current, resolveImage, links);
    state.current = next.state;
    const template = document.createElement("template");
    template.innerHTML = next.html;
    if (chunk.current)
      growNodes(
        chunk.current,
        shown.current ?? document.createDocumentFragment(),
        template.content,
      );
    shown.current = template.content;
  }, [source, locale, resolveImage, links, activeMath, activeCode, drawings]);
  return <div className="markdown-chunk" ref={chunk} />;
});

const MarkdownChunk = memo(function MarkdownChunk({
  source,
  locale,
  resolveImage,
  links,
  activeMath,
  activeCode,
  drawings,
}: ChunkProps) {
  const html = useMemo(() => {
    void activeMath;
    void activeCode;
    void drawings;
    return { __html: renderMarkdown(source, locale, resolveImage, undefined, links) };
  }, [source, locale, resolveImage, links, activeMath, activeCode, drawings]);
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
  {
    inline,
    genui,
    routerEntryId,
    streaming,
  }: { inline: boolean; genui: boolean; routerEntryId?: number; streaming: boolean },
) {
  const { projectId, workspaces, resolveFile } = env ?? {};
  const { segments, imageKey } = useMemo(() => {
    if (!projectId) return { segments: undefined, imageKey: "[]" };
    const hrefs = new Set<string>();
    const segments = segmentMarkdown(source, {
      genui,
      onImage: inline ? (href) => hrefs.add(href) : undefined,
      routerEntryId,
    });
    if (!inline) {
      for (const segment of segments) {
        if (segment.kind === "images") for (const item of segment.items) hrefs.add(item.href);
      }
    }
    return { segments, imageKey: JSON.stringify([...hrefs]) };
  }, [projectId, source, inline, genui, routerEntryId]);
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
    showError("Can’t find {message}", `#${anchorName(href)}`);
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
  documentView,
  jump,
  routerEntryId,
  resolveLink,
  genui = "none",
  message,
}: {
  source: string;
  resolveImage?: ((href: string) => string | undefined) | undefined;
  resolveLink?: ((href: string) => string | undefined) | undefined;
  streaming?: boolean;
  richBlocks?: boolean;
  documentView?: DocumentView;
  jump?: HeadingJump;
  routerEntryId?: number;
  genui?: GenuiAccess;
  message?: GenuiMessage;
}) {
  const { locale, t } = useI18n();
  const rich = useRichMarkdown();
  const needsMath = hasMathSyntax(source);
  const needsCode = hasFencedCode(source);
  const katexReady = useSyncExternalStore(subscribeKatex, isKatexReady);
  const hlReady = useSyncExternalStore(subscribeHighlighter, isHighlighterReady);
  const needsDiagram = hasDiagram(source);
  const version = useSyncExternalStore(subscribeDrawings, drawingsVersion);
  const drawings = needsDiagram ? version : 0;
  const { preset, scheme } = useTheme();
  const [preview, setPreview] = useState<{ src: string; name: string }>();
  const [wasStreaming, setWasStreaming] = useState(streaming);
  if (streaming && !wasStreaming) setWasStreaming(true);

  useEffect(() => {
    if (needsMath && !katexReady) void loadKatex();
  }, [needsMath, katexReady]);

  useEffect(() => {
    if (needsCode && !hlReady) void loadHighlighter();
  }, [needsCode, hlReady]);

  const activeMath = needsMath && katexReady;
  const activeCode = needsCode && hlReady;

  const access = effectiveAccess(genui, {
    enabled: rich?.genui !== false,
    streaming,
    end: message?.end,
  });
  const { segments, sources } = useWorkspaceImages(source, richBlocks ? rich : undefined, {
    inline: !resolveImage,
    genui: access !== "none",
    routerEntryId,
    streaming,
  });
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
  const chunks =
    wasStreaming || (segments && (segments.length > 1 || segments[0]?.kind !== "markdown"))
      ? (segments ?? [{ key: "md:0", kind: "markdown" as const, raw: source }])
      : undefined;
  const chunked = chunks !== undefined;

  const html = useMemo(() => {
    if (chunked) return undefined;
    void activeMath;
    void activeCode;
    void drawings;
    return {
      __html: renderMarkdown(source, locale, effectiveImageResolver, documentView, links),
    };
  }, [
    chunked,
    source,
    locale,
    effectiveImageResolver,
    links,
    activeMath,
    activeCode,
    drawings,
    documentView,
  ]);

  const documentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (documentView?.focus && html) revealPreview(documentRef.current);
  }, [documentView, html]);
  const jumped = useRef<HeadingJump>(undefined);
  const settled = activeMath === needsMath && activeCode === needsCode;
  useEffect(() => {
    if (!jump || !html || !settled || !documentRef.current || jumped.current === jump) return;
    jumped.current = jump;
    revealHeading(documentRef.current, `#${jump.heading}`);
  }, [jump, html, settled]);

  useEffect(() => {
    void source;
    void segments;
    void documentView;
    if (!needsDiagram) return;
    for (const code of documentRef.current?.querySelectorAll("[data-diagram] > pre > code") ?? [])
      requestDrawing(code.textContent ?? "", `${preset} ${scheme}`);
  }, [needsDiagram, source, segments, preset, scheme, documentView]);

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
          openEeveeRef(rich, ref);
          return;
        }
      }
      markdownAction(event.target, t, (src, name) => setPreview({ src, name }));
    },
    [t, rich, routerEntryId],
  );

  const imagePreview = preview && (
    <AttachmentPreview content={preview} close={() => setPreview(undefined)} />
  );
  if (chunks) {
    const Chunk = wasStreaming ? LiveChunk : MarkdownChunk;
    return (
      <>
        {imagePreview}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: delegates native link and button activation. */}
        <div
          ref={documentRef}
          className="markdown"
          data-streaming={streaming || undefined}
          onClick={onClick}
          onKeyDown={pressOnSpace}
        >
          {chunks.map((segment) => {
            if (segment.kind === "cards") {
              return rich && <EeveeCardGroup key={segment.key} items={segment.items} env={rich} />;
            }
            if (segment.kind === "images") {
              return (
                rich && (
                  <WorkspaceImageGroup
                    key={segment.key}
                    items={segment.items}
                    sources={sources}
                    env={rich}
                  />
                )
              );
            }
            const markdown = (
              <Chunk
                key={segment.key}
                source={segment.raw}
                locale={locale}
                resolveImage={effectiveImageResolver}
                links={links}
                activeMath={activeMath}
                activeCode={activeCode}
                drawings={drawings}
              />
            );
            if (segment.kind !== "genui") return markdown;
            return (
              rich && (
                <GenuiBlock
                  key={segment.key}
                  code={segment.code}
                  closed={segment.closed}
                  index={segment.index}
                  streaming={streaming}
                  access={access}
                  env={rich}
                  message={message}
                  routerEntryId={routerEntryId}
                  source={markdown}
                />
              )
            );
          })}
        </div>
      </>
    );
  }

  return (
    <>
      {imagePreview}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: delegates native link and button activation. */}
      <div
        ref={documentRef}
        className="markdown"
        onClick={onClick}
        onKeyDown={pressOnSpace}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered by our restricted Markdown renderer.
        dangerouslySetInnerHTML={html}
      />
    </>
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
  const documentView = useMemo(() => ({ source, focus }), [focus, source]);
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
        documentView={documentView}
        jump={maybeFrontmatter && !parserReady ? undefined : jump}
        source={body}
        resolveImage={resolveImage}
        resolveLink={resolveLink}
        richBlocks={false}
      />
    </>
  );
});
