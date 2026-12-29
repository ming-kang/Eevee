import { formatEeveeRef, type MessageAttachment, type RouterInputData } from "@eevee/protocol";
import { splitPromptPastes } from "./drafts.ts";
import type { Translate } from "./i18n-core.ts";
import { quoteAnchorLabel } from "./quote.ts";
import type { Prose } from "./transcript.ts";

export type UserReference = {
  kind: "file" | "ticket";
  label: string;
  detail?: string;
  file?: MessageAttachment;
};

function fileReference(file: MessageAttachment): UserReference {
  const label =
    file.kind === "workspace" ? (file.name ?? file.path.split("/").at(-1) ?? file.path) : file.name;
  const detail =
    file.kind === "asset"
      ? `eevee:asset/${file.assetId}`
      : file.kind === "workspace"
        ? formatEeveeRef({ kind: "file", workspace: file.workspace, path: file.path })
        : file.path;
  return { kind: "file", label, detail, file };
}

export function inputProse(input: RouterInputData) {
  const references = (input.files ?? input.attachments ?? []).map(fileReference);
  const split = input.pastes?.length ? splitPromptPastes(input.text, input.pastes) : undefined;
  return {
    text: input.text,
    ...(split?.items.length && { pastes: split.items, displayText: split.bodyText }),
    ...(input.annotations?.length && { annotations: input.annotations }),
    ...(references.length && { references }),
  };
}

export function fileOrigin(file: MessageAttachment, t: Translate) {
  return t(file.kind === "asset" ? "Saved" : file.kind === "local" ? "Reference" : "Mention");
}

export function userMessageText(item: Prose, t: Translate) {
  const quotes = item.annotations?.map(({ source, excerpt, feedback }) => {
    const quote = [source && quoteAnchorLabel(source), excerpt].filter(Boolean).join("\n");
    return [quote && `> ${quote.replaceAll("\n", "\n> ")}`, feedback].filter(Boolean).join("\n\n");
  });
  const files = item.references?.map(({ label, detail, file }) =>
    file ? `- ${fileOrigin(file, t)} · ${label} (${detail})` : `- ${label}`,
  );
  return [...(quotes ?? []), item.text, files?.join("\n")].filter(Boolean).join("\n\n");
}

export function userReferenceKey({ kind, label, detail }: UserReference) {
  return JSON.stringify([kind, label, detail]);
}
