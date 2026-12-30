import { type Annotation, API_PREFIX, assetUrl, type ProjectId } from "@eevee/protocol";
import { Clipboard, FileText, ImageIcon, Link2, Paperclip, X } from "lucide-react";
import { useMemo, useState } from "react";
import { sourceRoute } from "../lib/annotation-route.ts";
import { formatHash } from "../route.ts";
import { Button, Dialog, IconButton, Spinner } from "../ui/index.ts";
import { QuoteIcon } from "../ui/QuoteIcon.tsx";
import { ImagePreview, PasteEditor } from "./AttachmentDialogs.tsx";
import type { UploadAttachment } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { useLabels } from "./labels.ts";
import type { useUploads } from "./use-uploads.ts";

function sourceLink(projectId: ProjectId, item: Annotation) {
  const route = sourceRoute(projectId, item);
  const source = item.source;
  if (!route || !source) return;
  const label =
    source.kind === "ticket"
      ? `${source.ticketId} · ${source.title}`
      : source.kind === "message"
        ? `${route.workerId ?? "Router"} · ${route.entry}`
        : `${source.path}${route.line ? `:${route.line}` : source.page ? ` · p.${source.page}` : ""}${route.revision ? " (HEAD)" : ""}`;
  return { label, url: formatHash(route) };
}

function bytes(n: number) {
  const index = n > 0 ? Math.min(3, Math.floor(Math.log10(n) / 3)) : 0;
  return `${Number((n / 1000 ** index).toFixed(1))} ${["B", "KB", "MB", "GB"][index]}`;
}

function QuoteChip({
  item,
  projectId,
  store,
}: {
  item: Annotation;
  projectId: ProjectId;
  store: DraftStore;
}) {
  const t = useLabels();
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState(item.feedback ?? "");
  const source = sourceLink(projectId, item);
  const title = source?.label ?? item.excerpt ?? t.annotation;
  function remove() {
    store.change((draft) => ({
      ...draft,
      annotations: draft.annotations.filter((a) => a !== item),
    }));
  }
  function save() {
    store.change((draft) => ({
      ...draft,
      annotations: draft.annotations.map((a) =>
        a === item ? { ...a, feedback: feedback || undefined } : a,
      ),
    }));
    setOpen(false);
  }
  return (
    <span className="cmp-clip">
      <button
        type="button"
        className="cmp-clip-main"
        title={[title, item.excerpt, item.feedback].filter(Boolean).join("\n")}
        onClick={() => {
          setFeedback(item.feedback ?? "");
          setOpen(true);
        }}
      >
        <QuoteIcon />
        <span>
          {title}
          {item.feedback && ` · ${item.feedback}`}
        </span>
      </button>
      <IconButton size="sm" aria-label={`${t.remove} ${title}`} onClick={remove}>
        <X size={13} />
      </IconButton>
      <Dialog
        open={open}
        title={t.annotation}
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button onClick={remove}>
              <span>{t.remove}</span>
            </Button>
            <Button variant="solid" onClick={save}>
              <span>{t.save}</span>
            </Button>
          </>
        }
      >
        {source && (
          <a
            className="cmp-source"
            href={source.url}
            title={t.source}
            onClick={() => setOpen(false)}
          >
            {source.label}
          </a>
        )}
        <blockquote className="cmp-quote">{item.excerpt}</blockquote>
        <textarea
          rows={3}
          className="cmp-editor cmp-feedback"
          aria-label={t.feedback}
          placeholder={t.feedback}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
        />
      </Dialog>
    </span>
  );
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
  const { attachments, annotations, pastes } = store.snapshot().draft;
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
  const occurrences = new Map<string, number>();
  if (!attachments.length && !annotations.length && !pastes.length) return null;
  return (
    <div className="cmp-clips" aria-live="polite">
      {annotations.map((item) => {
        const key = JSON.stringify([item.source, item.excerpt]);
        const occurrence = occurrences.get(key) ?? 0;
        occurrences.set(key, occurrence + 1);
        return (
          <QuoteChip key={`${key}:${occurrence}`} item={item} projectId={projectId} store={store} />
        );
      })}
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
