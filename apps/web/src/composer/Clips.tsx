import { API_PREFIX, assetUrl, type ProjectId } from "@eevee/protocol";
import { Clipboard, FileText, ImageIcon, Link2, Paperclip, X } from "lucide-react";
import { useMemo, useState } from "react";
import { Button, IconButton, Spinner } from "../ui/index.ts";
import { ImagePreview, PasteEditor } from "./AttachmentDialogs.tsx";
import type { UploadAttachment } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { useLabels } from "./labels.ts";
import { canRetryUpload } from "./upload-queue.ts";
import type { useUploads } from "./use-uploads.ts";

function bytes(n: number) {
  const index = n > 0 ? Math.min(3, Math.floor(Math.log10(n) / 3)) : 0;
  return `${Number((n / 1000 ** index).toFixed(1))} ${["B", "KB", "MB", "GB"][index]}`;
}

function FileChip({
  item,
  projectId,
  uploads,
  reference,
}: {
  item: UploadAttachment;
  projectId: ProjectId;
  uploads: ReturnType<typeof useUploads>;
  reference: () => void;
}) {
  const t = useLabels();
  const [preview, setPreview] = useState(false);
  const { name, size, status, localId } = item;
  const file = item.status === "ready" ? item.file : undefined;
  const problem = item.status === "failed" ? item.error || t.interrupted : undefined;
  const src = !file?.mimeType?.startsWith("image/")
    ? undefined
    : file.kind === "asset"
      ? assetUrl(projectId, file.assetId)
      : file.kind === "workspace"
        ? `${API_PREFIX}/projects/${projectId}/files/raw?${new URLSearchParams({ workspace: file.workspace, relPath: file.path })}`
        : undefined;
  const Icon = src
    ? ImageIcon
    : file?.kind === "local"
      ? Link2
      : file?.mimeType?.startsWith("text/")
        ? FileText
        : Paperclip;
  const title = [file && "path" in file ? file.path : name, problem].filter(Boolean).join(": ");
  const body = (
    <>
      {status === "uploading" ? <Spinner /> : <Icon size={14} />}
      <span>{name}</span>
      <span>{status === "uploading" ? t.uploading : problem || bytes(size)}</span>
    </>
  );
  return (
    <span className="cmp-clip" data-status={status} title={title}>
      {src ? (
        <button
          type="button"
          className="cmp-clip-main"
          aria-label={`${t.preview} ${name}`}
          onClick={() => setPreview(true)}
        >
          {body}
        </button>
      ) : (
        <span className="cmp-clip-main">{body}</span>
      )}
      {canRetryUpload(item) && (
        <Button size="sm" onClick={() => uploads.retry(item)}>
          <span>{t.retry}</span>
        </Button>
      )}
      {problem === t.oversize && (
        <Button size="sm" onClick={reference}>
          <span>{t.reference}</span>
        </Button>
      )}
      <IconButton
        size="sm"
        aria-label={`${t.remove} ${name}`}
        onClick={() => uploads.remove(localId)}
      >
        <X size={13} />
      </IconButton>
      {preview && src && (
        <ImagePreview
          name={name}
          src={src}
          close={() => setPreview(false)}
          save={(marked) => uploads.attach([marked], localId)}
        />
      )}
    </span>
  );
}

export function Clips({
  store,
  projectId,
  uploads,
  reference,
}: {
  projectId: ProjectId;
  store: DraftStore;
  uploads: ReturnType<typeof useUploads>;
  reference: (id: string) => void;
}) {
  const t = useLabels();
  const [pasteId, openPaste] = useState<string>();
  const { attachments, pastes } = store.snapshot().draft;
  const summaries = useMemo(
    () =>
      pastes.map(({ localId, name, text }) => ({
        localId,
        name,
        summary: text.slice(0, 70).split(/[\n\r]/)[0],
        title: text.slice(0, 220),
        lines: text.split(/\r\n?|\n/).length,
        length: text.length,
      })),
    [pastes],
  );
  const editing = pastes.find((p) => p.localId === pasteId);
  function save(text: string, inline = false) {
    store.change((draft) => ({
      ...draft,
      text: inline ? [draft.text, text].filter(Boolean).join("\n\n") : draft.text,
      pastes: draft.pastes.flatMap((item) =>
        item.localId !== pasteId ? item : !text || inline ? [] : { ...item, text },
      ),
    }));
    openPaste(undefined);
  }
  if (!attachments.length && !pastes.length) return null;
  return (
    <div className="cmp-clips" aria-live="polite">
      {summaries.map(({ localId, name, title, summary, lines, length }) => (
        <span className="cmp-clip cmp-paste" key={localId}>
          <button
            type="button"
            className="cmp-clip-main"
            onClick={() => openPaste(localId)}
            title={title}
          >
            <Clipboard size={14} />
            <span>
              {name} · {summary}
            </span>
            <span>{t.pasteSize(lines, length)}</span>
          </button>
          <IconButton
            size="sm"
            aria-label={`${t.remove} ${name}`}
            onClick={() =>
              store.change((draft) => ({
                ...draft,
                pastes: draft.pastes.filter((p) => p.localId !== localId),
              }))
            }
          >
            <X size={13} />
          </IconButton>
        </span>
      ))}
      {attachments.map((item) => (
        <FileChip
          item={item}
          key={item.localId}
          projectId={projectId}
          uploads={uploads}
          reference={() => reference(item.localId)}
        />
      ))}
      {editing && <PasteEditor item={editing} close={() => openPaste(undefined)} save={save} />}
    </div>
  );
}
