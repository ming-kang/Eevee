import { isProjectImage, type ProjectId } from "@eevee/protocol";
import { createContext, useContext } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { ImageGallery, type ImageGalleryProps } from "./ImageGallery.tsx";
import { labels } from "./labels.ts";
import { ContentSource, type MarkdownFileRef, markdownReference, workspaceImage } from "./links.ts";
import { useVisible } from "./use-visible.ts";

export const ProjectImages = createContext<Pick<ImageGalleryProps, "lightbox"> | null>(null);

type ImageProps = { src: string; alt: string; linked?: boolean };

function InlineImage({ src, alt, linked }: ImageProps) {
  const t = labels[useLocale()];
  const policy = useContext(ProjectImages);
  if (linked)
    return (
      <img
        className="md-linked-image"
        src={src}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
      />
    );
  return (
    <ImageGallery
      className="md-inline-image"
      images={[{ src, name: alt || t.preview, alt }]}
      lightbox={policy?.lightbox}
    />
  );
}

function WorkspaceImage({
  projectId,
  file,
  alt,
  linked,
}: {
  projectId: ProjectId;
  file: MarkdownFileRef;
  alt: string;
  linked?: boolean;
}) {
  const projectOnly = !!useContext(ProjectImages);
  const { ref, visible } = useVisible<HTMLSpanElement>({ once: projectOnly });
  const t = labels[useLocale()];
  const image = workspaceImage(client, projectId, file);
  const { data, loading, error } = useQuery(image.key, visible, image.load);
  const label = alt || file.path;
  return (
    <span ref={ref} className="md-workspace-image" aria-busy={loading}>
      {data ? (
        <InlineImage src={data} alt={label} linked={linked} />
      ) : error || data === null ? (
        `${label} · ${t.unavailable}`
      ) : (
        label
      )}
    </span>
  );
}

export function MarkdownImage({
  src,
  projectId,
  alt,
  linked,
}: ImageProps & { projectId?: ProjectId }) {
  const from = useContext(ContentSource);
  const projectOnly = !!useContext(ProjectImages);
  const t = labels[useLocale()];
  if (projectOnly && !isProjectImage(src)) return alt ? `${alt} · ${t.unavailable}` : t.unavailable;
  if (
    !projectOnly &&
    (/^(?:https:\/\/|data:image\/(?:png|jpeg|gif|webp|avif);base64,)/i.test(src) ||
      ((!from || !("workspace" in from)) && src.startsWith("/api/")))
  )
    return <InlineImage src={src} alt={alt} linked={linked} />;
  const file = markdownReference(src, from);
  if (file?.kind !== "file") return alt;
  const id = file.projectId ?? projectId;
  if (!id) return alt;
  return <WorkspaceImage projectId={id} file={file} alt={alt} linked={linked} />;
}
