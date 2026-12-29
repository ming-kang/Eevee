import {
  type Annotation,
  type InputMode,
  type MessageAttachment,
  type RestoreRouterInputsResponse,
  type SendMessageRequest,
  splitAnnotations,
} from "@eevee/protocol";

export type PasteBlock = { localId: string; name: string; text: string };
export type UploadAttachment = { localId: string; name: string; size: number } & (
  | { status: "ready"; file: MessageAttachment }
  | { status: "uploading" }
  | { status: "failed"; error: string }
);
export type Content = {
  text: string;
  attachments: UploadAttachment[];
  pastes: PasteBlock[];
  annotations: Annotation[];
  submission?: { requestId: string; mode: InputMode };
};
export type Draft = Content & { returned?: { id: number; mode: InputMode; previous: Content } };
export type Returned = RestoreRouterInputsResponse["restored"][number];

export const emptyDraft = (): Draft => ({ text: "", attachments: [], pastes: [], annotations: [] });
export const hasContent = (draft: Content) =>
  !!(
    draft.text.trim() ||
    draft.attachments.length ||
    draft.pastes.length ||
    draft.annotations.length
  );
export const canSend = (draft: Draft) =>
  draft.attachments.every(({ status }) => status === "ready") &&
  !!(
    draft.text.trim() ||
    draft.annotations.length ||
    draft.attachments.length ||
    draft.pastes.some(({ text }) => text.trim())
  );

export function addText(draft: Draft, raw: string): Draft | undefined {
  const text = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
    .trim();
  if (
    !text ||
    text.length > 4000 ||
    /^[/／][^\s/]/.test(text) ||
    text.includes("/skill:") ||
    splitAnnotations(text).annotations.length ||
    /^[/／][^\s/]*(?:\s|$)/.test(draft.text.trimStart())
  )
    return;
  return { ...draft, text: [draft.text, text].filter(Boolean).join("\n\n") };
}

export function isLongPaste(text: string) {
  return text.length >= 2000 || text.split(/\r\n?|\n/, 40).length >= 40;
}

const LONG = 30000;
export function composePrompt(text: string, pasteTexts: readonly string[]) {
  const long = text.length >= LONG;
  return [long ? "" : text, ...pasteTexts, long ? text : ""].filter(Boolean).join("\n\n");
}

export function splitPastes(text: string, meta: NonNullable<Returned["pastes"]>) {
  const plain = { text, pastes: [] as PasteBlock[] };
  if (!meta.length) return plain;
  const size = meta.reduce((sum, { length }) => (length ? sum + length + (sum ? 2 : 0) : sum), 0);
  const bodyLength = text.length - size - (size && text.length > size ? 2 : 0);
  if (bodyLength < 0) return plain;
  const body = bodyLength >= LONG ? text.slice(-bodyLength) : text.slice(0, bodyLength);
  let offset = bodyLength < LONG ? bodyLength : 0;
  const pastes = meta.map(({ name, length }) => {
    if (length && offset) offset += 2;
    const value = text.slice(offset, offset + length);
    offset += length;
    return { localId: crypto.randomUUID(), name, text: value };
  });
  if (
    pastes.some((paste, i) => paste.text.length !== meta[i]?.length) ||
    composePrompt(
      body,
      pastes.map((p) => p.text),
    ) !== text
  )
    return plain;
  return { text: body, pastes };
}

export function readyFile(
  file: MessageAttachment,
  localId: string = crypto.randomUUID(),
): UploadAttachment {
  return {
    localId,
    status: "ready",
    name: file.name ?? (file.kind === "workspace" ? file.path : ""),
    size: file.size ?? 0,
    file,
  };
}

export function editReturned(draft: Draft, item: Returned, mode: InputMode): Draft {
  if (draft.returned) return draft;
  return {
    ...splitPastes(item.text, item.pastes ?? []),
    annotations: item.annotations ?? [],
    attachments: item.attachments?.map((file) => readyFile(file)) ?? [],
    returned: { id: item.id, mode, previous: draft },
  };
}

export function removeFile(draft: Draft, localId: string): Draft {
  return { ...draft, attachments: draft.attachments.filter((file) => file.localId !== localId) };
}

export function prepare(draft: Draft, mode: InputMode): Draft {
  return draft.submission
    ? draft
    : {
        ...draft,
        submission: { requestId: crypto.randomUUID(), mode: draft.returned?.mode ?? mode },
      };
}

export function payload(draft: Draft): SendMessageRequest {
  if (!draft.submission || !canSend(draft)) throw new Error("Draft is not ready to send");
  return {
    text: composePrompt(
      draft.text,
      draft.pastes.map((item) => item.text),
    ),
    attachments: draft.attachments.flatMap((item) => (item.status === "ready" ? [item.file] : [])),
    ...(draft.pastes.length
      ? { pastes: draft.pastes.map(({ name, text }) => ({ name, length: text.length })) }
      : {}),
    ...(draft.annotations.length ? { annotations: draft.annotations } : {}),
    ...(draft.returned ? { returnId: draft.returned.id } : {}),
    ...draft.submission,
  };
}
