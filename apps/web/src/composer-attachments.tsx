import {
  assetUrl,
  MAX_ASSET_BYTES,
  type ProjectId,
  type Workspace,
  workspaceRoot,
} from "@eevee/protocol";
import { FileCheck, FileText, FileWarning, Link2, X } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { AttachmentPreview, type AttachmentPreviewContent } from "./attachment-preview.tsx";
import { assetRequest, sortAttachments } from "./composer-paste.ts";
import { formatBytes } from "./document-text.ts";
import { type Problem, ProblemError, problemText, toProblem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { workspaceUrl } from "./preview.ts";
import type { useDraft } from "./use-draft.ts";

const MARKABLE: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/bmp",
  "image/avif",
]);
type Failure = { id: number; name: string; problem: Problem; oversized?: boolean };

function tooLarge(name: string): Problem {
  return { text: "“{name}” exceeds the 500 MB import limit.", params: { name } };
}

export function useAttachments(projectId: ProjectId, { store }: ReturnType<typeof useDraft>) {
  const generation = store.generation();
  const [progress, setProgress] = useState<{ name: string; remaining: number }>();
  const [failed, setFailed] = useState<Failure[]>([]);
  const failureId = useRef(0);
  const pending = useRef<File[]>([]);
  const active = useRef<AbortController | null>(null);
  const mounted = useRef<{ store: typeof store; generation: number } | null>(null);
  const [picker, setPicker] = useState<"menu" | "oversized">();

  const cancel = useCallback(() => {
    pending.current = [];
    active.current?.abort();
    active.current = null;
    setProgress(undefined);
  }, []);

  useLayoutEffect(() => {
    mounted.current = { store, generation };
    setPicker(undefined);
    setFailed([]);
    return () => {
      mounted.current = null;
      cancel();
    };
  }, [store, generation, cancel]);

  const current = () =>
    mounted.current?.store === store &&
    mounted.current.generation === generation &&
    generation === store.generation() &&
    !store.snapshot().busy;

  async function upload(file: File, signal: AbortSignal) {
    if (signal.aborted || !current()) throw new ProblemError({ text: "Cancelled" });
    if (file.size > MAX_ASSET_BYTES) throw new ProblemError(tooLarge(file.name));
    return api.uploadAsset(projectId, assetRequest(file), file, signal);
  }

  async function drain(controller: AbortController) {
    while (current() && !controller.signal.aborted) {
      const file = pending.current.shift();
      if (!file) break;
      setProgress({ name: file.name, remaining: pending.current.length + 1 });
      try {
        const asset = await upload(file, controller.signal);
        if (controller.signal.aborted || !current()) break;
        store.change((draft) => ({ ...draft, attachments: [...draft.attachments, asset] }));
      } catch (error) {
        if (!controller.signal.aborted && current()) {
          const failure = { id: ++failureId.current, name: file.name, problem: toProblem(error) };
          setFailed((items) => [...items, failure]);
        }
      }
    }
    if (active.current === controller) cancel();
  }

  function add(files: readonly File[]) {
    if (!current()) return;
    const batch = sortAttachments(files);
    if (batch.oversized.length) {
      const errors = batch.oversized.map(({ name }) => ({
        id: ++failureId.current,
        name,
        problem: tooLarge(name),
        oversized: true,
      }));
      setFailed((items) => [...items, ...errors]);
    }
    if (!batch.accepted.length) return;
    pending.current.push(...batch.accepted);
    if (active.current) {
      const remaining = pending.current.length + 1;
      setProgress((item) => item && { ...item, remaining });
      return;
    }
    active.current = new AbortController();
    void drain(active.current);
  }

  return {
    add,
    upload,
    current,
    picker,
    setPicker,
    progress,
    cancel,
    pending: () => !!active.current,
    failed,
    dismissFailure: (id: number) => setFailed((items) => items.filter((item) => item.id !== id)),
    dismissOversized: () => setFailed((items) => items.filter((item) => !item.oversized)),
  };
}

type Imports = ReturnType<typeof useAttachments>;

export function ImportStatus({ imports, reference }: { imports: Imports; reference: () => void }) {
  const { t } = useI18n();
  const { progress, failed } = imports;
  return (
    <>
      {progress && (
        <div className="composer-notice" role="status">
          <span>{t("Importing {name} · {remaining} left", progress)}</span>
          <button type="button" className="button" onClick={imports.cancel}>
            {t("Cancel")}
          </button>
        </div>
      )}
      {!!failed.length && (
        <div className="attachments import-failures" role="alert">
          {failed.map(({ id, name, problem, oversized }) => (
            <span
              className="attachment attachment-failed"
              key={id}
              title={`${name}: ${problemText(problem, t)}`}
            >
              <FileWarning aria-hidden="true" />
              <span className="truncate">{name}</span>
              <span className="shrink-0">
                {oversized ? `> ${formatBytes(MAX_ASSET_BYTES)}` : t("Failed")}
              </span>
              <span className="sr-only">{problemText(problem, t)}</span>
              <button
                className="attachment-remove"
                type="button"
                aria-label={t("Remove {name}", { name })}
                onClick={() => imports.dismissFailure(id)}
              >
                <X aria-hidden="true" />
              </button>
            </span>
          ))}
          {failed.some((item) => item.oversized) && (
            <button type="button" className="button" onClick={reference}>
              {t("Reference instead")}
            </button>
          )}
        </div>
      )}
    </>
  );
}

function sizeLabel(text: string) {
  return `${(new Blob([text]).size / 1_000).toFixed(1)} KB`;
}

export function DraftAttachments({
  input,
  imports,
  locked,
  projectId,
  workspaces,
}: {
  input: ReturnType<typeof useDraft>;
  imports: Imports;
  locked: boolean;
  projectId: ProjectId;
  workspaces: readonly Workspace[] | undefined;
}) {
  const { t } = useI18n();
  const { store } = input;
  const { attachments } = input.draft;
  const [preview, setPreview] = useState<number>();
  const marking = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (preview !== undefined) return () => marking.current?.abort();
  }, [preview]);
  if (!attachments.length) return null;

  const items = attachments.map((attachment) => {
    const name = attachment.name ?? t("Attachment");
    const path = "path" in attachment ? attachment.path : undefined;
    const root =
      attachment.kind === "workspace"
        ? workspaceRoot(workspaces ?? [], attachment.workspace)
        : undefined;
    const twins = attachments.filter((other) => other.name === attachment.name).length > 1;
    const content: AttachmentPreviewContent | undefined =
      attachment.kind === "paste"
        ? { name, text: attachment.text }
        : attachment.kind === "asset" && attachment.mimeType.startsWith("image/")
          ? { name, src: assetUrl(projectId, attachment.assetId) }
          : attachment.kind === "workspace" &&
              root !== undefined &&
              attachment.mimeType?.startsWith("image/")
            ? { name, src: workspaceUrl(projectId, root.key, attachment.path) }
            : undefined;
    const label =
      attachment.kind === "paste"
        ? `${name} · ${sizeLabel(attachment.text)}`
        : twins && path
          ? path.split(/[\\/]/).slice(-2).join("/")
          : name;
    const source =
      attachment.kind === "asset"
        ? t("Saved")
        : attachment.kind === "local"
          ? t("Reference")
          : attachment.kind === "workspace"
            ? t("Mention")
            : undefined;
    const title = source ? `${source} · ${path ?? name}` : name;
    const Icon = attachment.kind === "asset" ? FileCheck : Link2;
    return { name, label, title, content, Icon };
  });
  const images = items.flatMap(({ content }) => (content?.src ? [content] : []));
  const shown = preview === undefined ? undefined : items[preview]?.content;

  const markable = (image: AttachmentPreviewContent) => {
    const index = items.findIndex(({ content }) => content === image);
    const target = attachments[index];
    if (locked || image.src === undefined || !target || target.kind === "paste") return;
    const mimeType = target.mimeType ?? "";
    if (!MARKABLE.has(mimeType)) return;
    return {
      src: image.src,
      name: image.name,
      mimeType,
      save: async (file: globalThis.File) => {
        const controller = new AbortController();
        marking.current = controller;
        const marked = await imports.upload(file, controller.signal);
        if (controller.signal.aborted || !imports.current())
          throw new ProblemError({ text: "Cancelled" });
        store.change((current) => ({
          ...current,
          attachments: current.attachments.map((item) => (item === target ? marked : item)),
        }));
        return assetUrl(projectId, marked.assetId);
      },
    };
  };

  const remove = (index: number) =>
    store.change((current) => ({
      ...current,
      attachments: current.attachments.filter((_, i) => i !== index),
    }));

  return (
    <>
      <div className="attachments">
        {items.map(({ name, label, title, content, Icon }, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: identical attachments can be added more than once.
          <span className="attachment" key={`${index}:${name}`} title={title}>
            {content ? (
              <button
                className="attachment-open"
                type="button"
                aria-label={t("Preview {name}", { name })}
                onClick={() => setPreview(index)}
              >
                {content.src ? <img src={content.src} alt="" loading="lazy" /> : <FileText />}
                <span className="truncate">{label}</span>
              </button>
            ) : (
              <>
                <Icon aria-hidden="true" />
                <span className="truncate">{label}</span>
              </>
            )}
            <button
              className="attachment-remove"
              type="button"
              disabled={locked}
              aria-label={t("Remove {name}", { name })}
              onClick={() => remove(index)}
            >
              <X />
            </button>
          </span>
        ))}
      </div>
      {shown && preview !== undefined && (
        <AttachmentPreview
          content={shown}
          images={images}
          mark={markable}
          edit={
            shown.text === undefined || locked
              ? undefined
              : {
                  change: (text) =>
                    store.change((current) => ({
                      ...current,
                      attachments: current.attachments.map((item, i) =>
                        i === preview && item.kind === "paste" ? { ...item, text } : item,
                      ),
                    })),
                  inline: () =>
                    store.change((current) => {
                      const pasted = current.attachments[preview];
                      return {
                        ...current,
                        text: [current.text, pasted?.kind === "paste" ? pasted.text : ""]
                          .filter(Boolean)
                          .join("\n\n"),
                        attachments: current.attachments.filter((_, i) => i !== preview),
                      };
                    }),
                }
          }
          close={() => setPreview(undefined)}
        />
      )}
    </>
  );
}
