import type { InputMode, MessageAttachment } from "@eevee/protocol";
import { markdownQuote } from "./quote.ts";
import { readStorage, readStorageJson, removeStorage, writeStorage } from "./storage.ts";

type DraftAttachment = MessageAttachment | { kind: "paste"; name: string; text: string };
type DraftQuote = { text: string; label?: string };
export type Draft = {
  text: string;
  attachments: DraftAttachment[];
  quote?: DraftQuote;
  requestId?: string;
  mode?: InputMode;
};
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

export const emptyDraft = (): Draft => ({ text: "", attachments: [] });
export const routerDraftKey = (projectId: string) => `eevee:draft:router:${projectId}`;
export const ticketDraftKey = (projectId: string, ticketId: string) =>
  `eevee:draft:ticket:${projectId}:${ticketId}`;
export const workerDraftKey = (projectId: string, ticketId: string, conversationId: number) =>
  `eevee:draft:worker:${projectId}:${ticketId}:${conversationId}`;
export const newWorkerDraftKey = (projectId: string, ticketId: string) =>
  `eevee:draft:worker:${projectId}:${ticketId}:new`;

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

export function readDraft(storage: Storage | undefined, key: string): Draft {
  const draft = readStorageJson(key, storage);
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
    const rawQuote = "quote" in draft ? draft.quote : undefined;
    const quote: DraftQuote | undefined =
      rawQuote !== null &&
      typeof rawQuote === "object" &&
      "text" in rawQuote &&
      typeof rawQuote.text === "string" &&
      rawQuote.text.trim()
        ? {
            text: rawQuote.text,
            ...("label" in rawQuote && typeof rawQuote.label === "string" && rawQuote.label
              ? { label: rawQuote.label }
              : {}),
          }
        : undefined;
    const requestId =
      "requestId" in draft &&
      typeof draft.requestId === "string" &&
      /^[A-Za-z0-9._:-]{1,128}$/.test(draft.requestId)
        ? draft.requestId
        : undefined;
    return {
      text: draft.text,
      attachments,
      ...(quote ? { quote } : {}),
      ...(requestId ? { requestId } : {}),
      ...(requestId && "mode" in draft && draft.mode === "followUp"
        ? { mode: "followUp" as const }
        : {}),
    };
  }
  return emptyDraft();
}

export function writeDraft(storage: Storage | undefined, key: string, draft: Draft): boolean {
  if (draft.text || draft.attachments.length || draft.quote)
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
  return Boolean(draft.text.trim() || draft.attachments.length);
}

export function isLongPaste(text: string): boolean {
  return text.length >= 2_000 || text.split(/\r\n?|\n/).length >= 40;
}

export function draftMessage(draft: Draft) {
  const quote = draft.quote ? markdownQuote(draft.quote.text) : "";
  const text = [
    quote,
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
      next.quote === previous.quote)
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
