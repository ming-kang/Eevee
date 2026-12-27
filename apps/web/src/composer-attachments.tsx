import {
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type ProjectId,
  workspaceRoot,
} from "@eevee/protocol";
import { File, FileText, X } from "lucide-react";
import { useRef, useState } from "react";
import {
  AttachmentPreview,
  type AttachmentPreviewContent,
  imagePreview,
} from "./attachment-preview.tsx";
import { sortAttachments } from "./composer-paste.ts";
import type { Draft } from "./drafts.ts";
import { type Problem, ProblemError, toProblem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { workspaceUrl } from "./preview.ts";
import { ErrorLine } from "./ui.tsx";
import type { useDraft } from "./use-draft.ts";

const MARKABLE: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/bmp",
  "image/avif",
]);
const PHOTO_EDGE = 2560;
const PHOTO_QUALITY = 0.85;

async function shrinkPhoto(file: File): Promise<Blob> {
  if (file.size <= MAX_ATTACHMENT_BYTES) return file;
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    for (let edge = PHOTO_EDGE; edge >= 640; edge /= 2) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(
        Math.round(bitmap.width * scale),
        Math.round(bitmap.height * scale),
      );
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const smaller = await canvas.convertToBlob({ type: "image/jpeg", quality: PHOTO_QUALITY });
      if (smaller.size <= MAX_ATTACHMENT_BYTES) return smaller;
    }
  } finally {
    bitmap.close();
  }
  throw new Error("photo stays too large");
}

async function encodeFile(file: File): Promise<MessageAttachment> {
  const fail = (text: LocaleKey) => new ProblemError({ text, params: { name: file.name } });
  const blob = await shrinkPhoto(file).catch(() => {
    throw new ProblemError({
      text: "Not attached, over 4 MiB: {names}",
      params: { names: file.name },
    });
  });
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(fail("“{name}” couldn’t be read. Attach it again."));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(blob);
  });
  const data = url.split(",")[1];
  if (!data) throw fail("“{name}” is empty.");
  return {
    kind: "inline",
    name: blob === file ? file.name : file.name.replace(/\.[^.]*$|$/, ".jpg"),
    mimeType: blob.type || "application/octet-stream",
    data,
  };
}

export const attachedFiles = (attachments: Draft["attachments"]) =>
  attachments.filter(({ kind }) => kind !== "paste").length;

export function useAttachments({ draft, store }: ReturnType<typeof useDraft>) {
  const [reading, setReading] = useState(0);
  const [notice, setNotice] = useState<{
    problems: readonly Problem[];
    text: string;
    attachments: Draft["attachments"];
  }>();
  const pending = useRef(Promise.resolve());
  const problems =
    notice?.text === draft.text && notice.attachments === draft.attachments
      ? notice.problems
      : undefined;

  function refuse(...problems: readonly Problem[]) {
    const { text, attachments } = store.snapshot().draft;
    setNotice({ problems, text, attachments });
  }

  async function attach(files: readonly File[]) {
    const room = MAX_MESSAGE_ATTACHMENTS - attachedFiles(store.snapshot().draft.attachments);
    const { accepted, overLimit, oversized } = sortAttachments(files, room);
    const encoded = await Promise.allSettled(accepted.map(encodeFile));
    const added = encoded.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []));
    if (added.length)
      store.change((current) => ({ ...current, attachments: [...current.attachments, ...added] }));
    const names = (items: readonly File[]) => ({ names: items.map(({ name }) => name).join(", ") });
    const refused: Problem[] = [
      ...(oversized.length
        ? [{ text: "Not attached, over 4 MiB: {names}", params: names(oversized) } as const]
        : []),
      ...(overLimit.length
        ? [
            {
              text: "Not attached, only four files fit in one message: {names}",
              params: names(overLimit),
            } as const,
          ]
        : []),
      ...encoded.flatMap((item) => (item.status === "rejected" ? [toProblem(item.reason)] : [])),
    ];
    if (refused.length) refuse(...refused);
  }

  function add(files: readonly File[]) {
    if (!files.length || store.snapshot().busy) return;
    setReading((count) => count + 1);
    pending.current = pending.current
      .then(() => attach(files))
      .finally(() => setReading((count) => count - 1));
  }

  return { add, refuse, problems, reading: reading > 0 };
}

export function AttachmentProblems({ problems }: { problems?: readonly Problem[] }) {
  return problems?.map((problem) => (
    <ErrorLine key={`${problem.text}:${problem.params?.names}`} message={problem} />
  ));
}

function sizeLabel(text: string) {
  return `${(new Blob([text]).size / 1_000).toFixed(1)} KB`;
}

export function DraftAttachments({
  input,
  locked,
  projectId,
  workspaces,
}: {
  input: ReturnType<typeof useDraft>;
  locked: boolean;
  projectId: ProjectId;
  workspaces: readonly string[] | undefined;
}) {
  const { t } = useI18n();
  const { store } = input;
  const { attachments } = input.draft;
  const [preview, setPreview] = useState<number>();
  if (!attachments.length) return null;

  const items = attachments.map((attachment) => {
    const name = attachment.name ?? t("Attachment");
    const path = attachment.kind === "workspace" ? attachment.path : undefined;
    const root =
      attachment.kind === "workspace"
        ? workspaceRoot(workspaces ?? [], attachment.workspace)
        : undefined;
    const twins = attachments.filter((other) => other.name === attachment.name).length > 1;
    const content: AttachmentPreviewContent | undefined =
      attachment.kind === "paste"
        ? { name, text: attachment.text }
        : attachment.kind === "inline"
          ? imagePreview(attachment.mimeType, attachment.data, name)
          : root !== undefined && attachment.mimeType?.startsWith("image/")
            ? { name, src: workspaceUrl(projectId, root, attachment.path) }
            : undefined;
    const label =
      attachment.kind === "paste"
        ? `${name} · ${sizeLabel(attachment.text)}`
        : twins && path?.includes("/")
          ? path.split("/").slice(-2).join("/")
          : name;
    return { name, label, path, content };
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
        const marked = await encodeFile(file);
        store.change((current) => ({
          ...current,
          attachments: current.attachments.map((item) => (item === target ? marked : item)),
        }));
        return marked.kind === "inline" ? `data:${marked.mimeType};base64,${marked.data}` : "";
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
        {items.map(({ name, label, path, content }, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: identical attachments can be added more than once.
          <span className="attachment" key={`${index}:${name}`} title={path ?? name}>
            {content ? (
              <button
                className="attachment-open"
                type="button"
                aria-label={t("Preview {name}", { name })}
                onClick={() => setPreview(index)}
              >
                {content.src ? <img src={content.src} alt="" /> : <FileText />}
                <span className="truncate">{label}</span>
              </button>
            ) : (
              <>
                <File aria-hidden="true" />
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
