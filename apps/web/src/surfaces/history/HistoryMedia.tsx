import type { ProjectId, TreeRow } from "@eevee/protocol";
import { ArrowUpRight, ImageOff } from "lucide-react";
import { flushSync } from "react-dom";
import { pickLabel, useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { FileChip } from "../../render/FileChip.tsx";
import { ImageGallery, type ImageGalleryProps } from "../../render/ImageGallery.tsx";
import { labels as imageLabels } from "../../render/labels.ts";
import { ContentSource } from "../../render/links.ts";
import { MarkdownImage, ProjectImages } from "../../render/MarkdownImage.tsx";
import { MarkdownView, type MarkdownViewProps } from "../../render/MarkdownView.tsx";
import { useVisible } from "../../render/use-visible.ts";
import { Button, Spinner } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { historyMedia, nativeImages } from "./media.ts";
import "./media.css";

type MediaProps = {
  projectId: ProjectId;
  conversationId?: number;
  row: TreeRow;
  variant: "list" | "gallery" | "context";
  onLocate?: () => void;
};

export function HistoryMarkdown({
  onLocate,
  entryId,
  ...props
}: Omit<MarkdownViewProps, "source"> & Pick<MediaProps, "onLocate"> & { entryId: number }) {
  const locale = useLocale();
  return (
    <ProjectImages value={{ lightbox: preview(imageLabels[locale].preview, locale, onLocate) }}>
      <MarkdownView {...props} source={{ entryId }} />
    </ProjectImages>
  );
}

function preview(
  title: string,
  locale: ReturnType<typeof useLocale>,
  onLocate?: () => void,
): ImageGalleryProps["lightbox"] {
  return {
    title,
    className: "hs-lightbox",
    footer:
      onLocate &&
      ((close) => (
        <Button
          className="hs-locate-image"
          onClick={() => {
            flushSync(close);
            onLocate();
          }}
        >
          {pickLabel(locale, "定位消息", "Locate message")} <ArrowUpRight size={14} />
        </Button>
      )),
  };
}

function Unavailable() {
  return (
    <span className="hs-media-placeholder">
      <ImageOff size={16} />
      {imageLabels[useLocale()].unavailable}
    </span>
  );
}

function NativeImages({
  projectId,
  conversationId,
  entryId,
  lightbox,
}: {
  projectId: ProjectId;
  conversationId: number;
  entryId: number;
  lightbox: ImageGalleryProps["lightbox"];
}) {
  const { ref, visible } = useVisible<HTMLSpanElement>({ rootMargin: "0px", once: true });
  const locale = useLocale();
  const { data, error } = useQuery(`${projectId}:${conversationId}:${entryId}`, visible, (signal) =>
    nativeImages(
      projectId,
      { conversationId, entryId },
      (options) => client.listAgentEntries(projectId, { kind: "router" }, options),
      signal,
      pickLabel(locale, "图片", "Image"),
    ),
  );
  if (data?.length) return <ImageGallery images={data} lightbox={lightbox} />;
  if (data || error) return <Unavailable />;
  return (
    <span className="hs-media-placeholder" ref={ref}>
      {visible && <Spinner />}
    </span>
  );
}

export function HistoryMedia({ projectId, conversationId, row, variant, onLocate }: MediaProps) {
  const locale = useLocale();
  const { files, images, native, unavailable } = historyMedia(projectId, row);
  const refs = variant === "context" ? [] : (row.imageRefs ?? []);
  const showFiles = variant !== "gallery" && files.length > 0;
  const showImages = images.length > 0 || native || !!unavailable || refs.length > 0;
  if (!showFiles && !showImages) return null;
  const time = new Date(row.at).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const lightbox = preview(`${labels[locale].sources[row.source]} · ${time}`, locale, onLocate);
  const occurrences = new Map<string, number>();
  function key(id: string) {
    const n = occurrences.get(id) ?? 0;
    occurrences.set(id, n + 1);
    return `${id}:${n}`;
  }
  return (
    <div className="hs-media" data-variant={variant}>
      {showImages && (
        <div className="hs-media-images">
          <ImageGallery images={images} lightbox={lightbox} />
          <ProjectImages value={{ lightbox }}>
            <ContentSource value={{ entryId: row.entryId }}>
              {refs.map(({ src, alt }) => (
                <MarkdownImage key={key(src)} src={src} alt={alt} projectId={projectId} />
              ))}
            </ContentSource>
          </ProjectImages>
          {native && conversationId && (
            <NativeImages
              key={`${projectId}:${conversationId}:${row.entryId}`}
              projectId={projectId}
              conversationId={conversationId}
              entryId={row.entryId}
              lightbox={lightbox}
            />
          )}
          {(!!unavailable || (native && !conversationId)) && <Unavailable />}
        </div>
      )}
      {showFiles && (
        <div className="hs-media-files">
          {files.map((file) => (
            <FileChip
              key={key(file.kind === "asset" ? file.assetId : file.path)}
              className="hs-media-file"
              projectId={projectId}
              file={file}
            />
          ))}
        </div>
      )}
    </div>
  );
}
