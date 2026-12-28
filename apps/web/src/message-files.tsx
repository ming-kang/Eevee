import { assetUrl, type MessageAttachment, workspaceRoot } from "@eevee/protocol";
import { Download, FileText, Link2 } from "lucide-react";
import { useState } from "react";
import { addressOf } from "./address.ts";
import { api } from "./api.ts";
import { AttachmentPreview, type AttachmentPreviewContent } from "./attachment-preview.tsx";
import { CopyButton } from "./copy-button.tsx";
import { formatBytes } from "./document-text.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { fileOrigin, type UserReference, userReferenceKey } from "./message-references.ts";
import { PlaceLink } from "./place-link.tsx";
import { useRichMarkdown } from "./rich-markdown.tsx";

function LocalFile({ file }: { file: Extract<MessageAttachment, { kind: "local" }> }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<LocaleKey>("Check file");
  async function check() {
    setStatus("Checking…");
    try {
      const { file: current } = await api.listDirectories({
        mode: "files",
        inspect: true,
        path: file.path,
      });
      setStatus(
        !current
          ? "File unavailable"
          : current.size !== file.size || current.modifiedAt !== file.modifiedAt
            ? "File changed"
            : "Size and modification time match",
      );
    } catch {
      setStatus("File unavailable");
    }
  }
  return (
    <>
      <Link2 aria-hidden="true" />
      <span>{file.path}</span>
      <CopyButton label="Copy path" text={file.path} className="footer-icon-action" />
      <button
        type="button"
        data-find-skip
        title={t("Check file")}
        disabled={status === "Checking…"}
        onClick={() => void check()}
      >
        {t(status)}
      </button>
    </>
  );
}

function ImageButton({
  image,
  open,
}: {
  image: AttachmentPreviewContent & { src: string };
  open: () => void;
}) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  if (failed) return <span>{t("Image unavailable")}</span>;
  return (
    <button
      type="button"
      className="sent-image"
      aria-label={t("Preview {name}", { name: image.name })}
      onClick={open}
    >
      <img src={image.src} alt="" loading="lazy" onError={() => setFailed(true)} />
    </button>
  );
}

export function MessageReferences({ references }: { references: readonly UserReference[] }) {
  const rich = useRichMarkdown();
  const { t } = useI18n();
  const [preview, setPreview] = useState<AttachmentPreviewContent>();
  const rows = references.map((reference) => {
    const { file, label } = reference;
    const url = rich && file?.kind === "asset" ? assetUrl(rich.projectId, file.assetId) : undefined;
    const image =
      url && file?.mimeType?.startsWith("image/") ? { name: label, src: url } : undefined;
    return { reference, url, image };
  });
  return (
    <>
      <ul className="message-references">
        {rows.map(({ reference, url, image }, position) => {
          const { file, detail, label } = reference;
          const key = `${userReferenceKey(reference)}:${position}`;
          if (!file || !rich)
            return (
              <li key={key} title={detail}>
                {label}
              </li>
            );
          const ref =
            file.kind === "workspace"
              ? { kind: "file" as const, path: file.path, workspace: file.workspace }
              : undefined;
          const location =
            file.kind === "workspace"
              ? `${workspaceRoot(rich.workspaces, file.workspace)?.path ?? file.workspace} · ${file.path}`
              : detail;
          return (
            <li key={key} className="sent-file" title={location}>
              {image && <ImageButton image={image} open={() => setPreview(image)} />}
              <span data-find-skip className="sent-file-origin">
                {fileOrigin(file, t)}
              </span>
              {url && (
                <a
                  href={url}
                  download={label}
                  target="_blank"
                  rel="noopener"
                  title={`${t("Download file")} · ${detail}`}
                >
                  <Download aria-hidden="true" />
                  {label}
                </a>
              )}
              {ref && (
                <PlaceLink href={addressOf(ref, rich.projectId)} open={() => rich.openFileRef(ref)}>
                  <FileText aria-hidden="true" />
                  {label}
                </PlaceLink>
              )}
              {file.kind === "local" && <LocalFile file={file} />}
              {file.size !== undefined && (
                <span data-find-skip className="sent-file-origin">
                  {formatBytes(file.size)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {preview && (
        <AttachmentPreview
          content={preview}
          images={rows.flatMap(({ image }) => (image ? [image] : []))}
          close={() => setPreview(undefined)}
        />
      )}
    </>
  );
}
