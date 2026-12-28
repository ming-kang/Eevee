import {
  type InputMode,
  type MessageAttachment,
  MessageAttachmentSchema,
  type ProjectId,
  type RestoreRouterInputsResponse,
  validateWithSchema,
} from "@eevee/protocol";
import { type Annotation, isAnnotation } from "./quote.ts";
import { readStorage, readStorageJson, removeStorage, writeStorage } from "./storage.ts";

type DraftAttachment = MessageAttachment | { kind: "paste"; name: string; text: string };
type DraftContent = {
  text: string;
  attachments: DraftAttachment[];
  annotations?: Annotation[];
  requestId?: string;
  mode?: InputMode;
};
export type QueuedContent = RestoreRouterInputsResponse["restored"][number];
export type Draft = DraftContent & {
  paused?: DraftContent;
  withdrawn?: { id: number; mode: InputMode };
};
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

export const emptyDraft = (): Draft => ({ text: "", attachments: [] });
export const routerDraftKey = (projectId: ProjectId) => `eevee:draft:router:${projectId}`;
function isAttachment(value: unknown): value is DraftAttachment {
  if (value === null || typeof value !== "object" || !("kind" in value)) return false;
  if ("name" in value && typeof value.name !== "string") return false;
  if (value.kind === "paste")
    return "name" in value && "text" in value && typeof value.text === "string";
  return validateWithSchema(MessageAttachmentSchema, value).ok;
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
  if (!paused || !("withdrawn" in saved)) return draft;
  const row = saved.withdrawn;
  if (
    !row ||
    typeof row !== "object" ||
    !("id" in row) ||
    typeof row.id !== "number" ||
    !Number.isSafeInteger(row.id) ||
    row.id < 1
  )
    return draft;
  const mode = "mode" in row && row.mode === "followUp" ? "followUp" : "steer";
  return { ...draft, paused, withdrawn: { id: row.id, mode } };
}

export function editQueuedDraft(
  draft: Draft,
  input: QueuedContent,
  mode: InputMode = "steer",
): Draft {
  if (draft.paused) return draft;
  const { id, ...content } = input;
  return {
    ...content,
    attachments: input.attachments ?? [],
    paused: draft,
    withdrawn: { id, mode },
  };
}

export function leaveDraft(draft: Draft): Draft {
  return draft.paused ?? emptyDraft();
}

export function writeDraft(storage: Storage | undefined, key: string, draft: Draft): boolean {
  if (draft.text || draft.attachments.length || draft.annotations?.length || draft.paused)
    return writeStorage(key, JSON.stringify(draft), storage);
  return removeStorage(key, storage);
}

export function hasSavedDraft(key: string, storage?: Pick<Storage, "getItem">): boolean {
  return Boolean(readStorage(key, storage));
}

export function readDraftOverflow(storage: Storage | undefined, key: string): boolean {
  return readStorage(key, storage) === '{"overflow":true}';
}

export function writeDraftOverflow(storage: Storage | undefined, key: string): boolean {
  return writeStorage(key, '{"overflow":true}', storage);
}

export function hasDraft(draft: Draft): boolean {
  return Boolean(draft.text.trim() || draft.attachments.length || draft.annotations?.length);
}

export function appendAnnotation(draft: Draft, annotation: Annotation): Draft {
  return { ...draft, annotations: [...(draft.annotations ?? []), annotation] };
}

export function isLongPaste(text: string): boolean {
  return text.length >= 2_000 || text.split(/\r\n?|\n/).length >= 40;
}

const LONG_MESSAGE_CHARS = 30_000;

export function draftMessage(draft: Draft) {
  const long = draft.text.length >= LONG_MESSAGE_CHARS;
  const text = [
    long ? "" : draft.text,
    ...draft.attachments.flatMap((item) => (item.kind === "paste" ? [item.text] : [])),
    long ? draft.text : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const attachments = draft.attachments.filter((item) => item.kind !== "paste");
  return {
    text,
    attachments,
    ...(draft.annotations?.length && { annotations: draft.annotations }),
    ...(draft.withdrawn && { returnId: draft.withdrawn.id }),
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
