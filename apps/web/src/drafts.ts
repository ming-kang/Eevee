import type { InputMode, MessageAttachment, ProjectId } from "@eevee/protocol";
import { type Annotation, annotationBlock, isAnnotation, splitAnnotations } from "./quote.ts";
import { readStorage, readStorageJson, removeStorage, writeStorage } from "./storage.ts";

type DraftAttachment = MessageAttachment | { kind: "paste"; name: string; text: string };
type DraftContent = {
  text: string;
  attachments: DraftAttachment[];
  annotations?: Annotation[];
  requestId?: string;
  mode?: InputMode;
};
export type Draft = DraftContent & { paused?: DraftContent; detached?: DraftContent[] };
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

export const emptyDraft = (): Draft => ({ text: "", attachments: [] });
export const routerDraftKey = (projectId: ProjectId) => `eevee:draft:router:${projectId}`;
function isAttachment(value: unknown): value is DraftAttachment {
  if (value === null || typeof value !== "object" || !("kind" in value)) return false;
  if ("name" in value && typeof value.name !== "string") return false;
  switch (value.kind) {
    case "paste":
      return "name" in value && "text" in value && typeof value.text === "string";
    case "inline":
      return (
        "mimeType" in value &&
        typeof value.mimeType === "string" &&
        "data" in value &&
        typeof value.data === "string"
      );
    case "workspace":
      return (
        "workspace" in value &&
        Number.isInteger(value.workspace) &&
        "path" in value &&
        typeof value.path === "string"
      );
    default:
      return false;
  }
}

function parseContent(draft: unknown): DraftContent | undefined {
  if (
    draft !== null &&
    typeof draft === "object" &&
    "text" in draft &&
    typeof draft.text === "string"
  ) {
    const attachments =
      "attachments" in draft && Array.isArray(draft.attachments)
        ? draft.attachments.filter(isAttachment)
        : [];
    const annotations =
      "annotations" in draft && Array.isArray(draft.annotations)
        ? draft.annotations.filter(isAnnotation)
        : [];
    const requestId =
      "requestId" in draft &&
      typeof draft.requestId === "string" &&
      /^[A-Za-z0-9._:-]{1,128}$/.test(draft.requestId)
        ? draft.requestId
        : undefined;
    return {
      text: draft.text,
      attachments,
      ...(annotations.length ? { annotations } : {}),
      ...(requestId ? { requestId } : {}),
      ...(requestId && "mode" in draft && draft.mode === "followUp"
        ? { mode: "followUp" as const }
        : {}),
    };
  }
  return undefined;
}

export function readDraft(storage: Storage | undefined, key: string): Draft {
  const saved = readStorageJson(key, storage);
  const draft = parseContent(saved);
  if (!draft || !saved || typeof saved !== "object") return emptyDraft();
  const paused = "paused" in saved && parseContent(saved.paused);
  const detached =
    "detached" in saved && Array.isArray(saved.detached)
      ? saved.detached.flatMap((item) => parseContent(item) ?? [])
      : [];
  return { ...draft, ...(paused && { paused }), ...(detached.length && { detached }) };
}

export function editQueuedDraft(draft: Draft, target: DraftContent | number): Draft {
  const { paused, detached = [], ...current } = draft;
  const next = typeof target === "number" ? detached[target] : target;
  if (paused || !next) return draft;
  const remaining = detached.filter((_, i) => i !== target);
  return { ...next, paused: current, ...(remaining.length && { detached: remaining }) };
}

export function leaveDraft({ paused, detached = [], ...current }: Draft, keep = false): Draft {
  const rows = keep && hasDraft(current) ? [...detached, current] : detached;
  return { ...(paused ?? emptyDraft()), ...(rows.length && { detached: rows }) };
}

export function writeDraft(storage: Storage | undefined, key: string, draft: Draft): boolean {
  if (
    draft.text ||
    draft.attachments.length ||
    draft.annotations?.length ||
    draft.paused ||
    draft.detached?.length
  )
    return writeStorage(key, JSON.stringify(draft), storage);
  return removeStorage(key, storage);
}

export function readDraftOverflow(storage: Storage | undefined, key: string): boolean {
  return readStorage(key, storage)?.startsWith('{"overflow":true,') ?? false;
}

export function writeDraftOverflow(
  storage: Storage | undefined,
  key: string,
  text: string,
): boolean {
  return writeStorage(key, JSON.stringify({ overflow: true, text }), storage);
}

export function hasDraft(draft: Draft): boolean {
  return Boolean(draft.text.trim() || draft.attachments.length || draft.annotations?.length);
}

export function appendAnnotation(draft: Draft, annotation: Annotation): Draft {
  return { ...draft, annotations: [...(draft.annotations ?? []), annotation] };
}

export function restoreInputs(
  draft: Draft,
  inputs: readonly { text: string; attachments?: readonly MessageAttachment[] }[],
): Draft {
  const recovered = inputs.map(({ text, attachments }) => {
    const { body, annotations } = splitAnnotations(text);
    return {
      text: body,
      attachments: [...(attachments ?? [])],
      ...(annotations.length && { annotations }),
    };
  });
  if (!recovered.length) return draft;
  const current = hasDraft(draft) || draft.paused ? draft : (recovered.shift() ?? draft);
  const detached = [...(draft.detached ?? []), ...recovered];
  return detached.length ? { ...current, detached } : current;
}

export function isLongPaste(text: string): boolean {
  return text.length >= 2_000 || text.split(/\r\n?|\n/).length >= 40;
}

export function draftMessage(draft: Draft) {
  const text = [
    annotationBlock(draft.annotations),
    draft.text.trim(),
    ...draft.attachments.flatMap((item) => (item.kind === "paste" ? [item.text] : [])),
  ]
    .filter(Boolean)
    .join("\n\n");
  const attachments = draft.attachments.filter((item) => item.kind !== "paste");
  return {
    text,
    attachments,
    ...(draft.requestId ? { requestId: draft.requestId } : {}),
    ...(draft.mode ? { mode: draft.mode } : {}),
  };
}

export function withRequestId(
  draft: Draft,
  createId: () => string,
  mode: InputMode = "steer",
): Draft {
  return draft.requestId
    ? draft
    : { ...draft, requestId: createId(), ...(mode === "followUp" ? { mode } : {}) };
}

export function reviseDraft(previous: Draft, next: Draft): Draft {
  if (
    !next.requestId ||
    (next.text === previous.text &&
      next.attachments === previous.attachments &&
      next.annotations === previous.annotations)
  ) {
    return next;
  }
  const { requestId: _requestId, mode: _mode, ...rest } = next;
  return rest;
}

export async function submitDraft(
  draft: Draft,
  send: (draft: Draft) => Promise<unknown>,
  clear: () => void,
) {
  await send(draft);
  clear();
}
