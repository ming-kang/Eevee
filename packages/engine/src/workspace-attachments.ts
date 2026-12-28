import { basename, isAbsolute } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { utf8HeadClip, utf8TailClip } from "@eevee/agent";
import { resolveUniqueWorkspacePath, type UserInput } from "@eevee/core";
import {
  type AssetAttachment,
  knownFileType,
  type MessageAttachment,
  TicketId,
  WorkerId,
  type Workspace,
} from "@eevee/protocol";
import { createAttachmentPreviewer } from "./attachment-preview.ts";
import { EngineError } from "./engine-error.ts";
import { requireWorkspace, resolveInsideWorkspace } from "./workspace-files.ts";

const binaryEnv: ExecutionEnv = new NodeExecutionEnv({ cwd: process.cwd() });

type WorkspaceAttachment = Extract<MessageAttachment, { kind: "workspace" }>;

const AT_TOKEN = /(?:^|\s)@("[^"]+"|[^\s@]+)/g;
const TRAILING_PUNCT = /[.,;:!?)\]]+$/;

function mentionCandidates(raw: string): string[] {
  const ref = raw.replace(TRAILING_PUNCT, "");
  if (TicketId.is(ref) || WorkerId.is(ref)) return [];
  const quoted = raw.startsWith('"') && raw.endsWith('"');
  const path = (quoted ? raw.slice(1, -1) : raw.replace(/^files?:/i, ""))
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
  const trimmed = quoted ? path : path.replace(TRAILING_PUNCT, "");
  return trimmed && trimmed !== path ? [path, trimmed] : [path];
}

async function resolveUniqueWorkspaceFile(
  workspaces: readonly Workspace[],
  token: string,
): Promise<WorkspaceAttachment | undefined> {
  if (isAbsolute(token)) return;
  const match = await resolveUniqueWorkspacePath(workspaces, { path: token });
  if (!match?.stats?.isFile()) return;
  return { kind: "workspace", ...match.target };
}

async function collectAttachments(
  attachments: readonly MessageAttachment[],
  text: string,
  workspaces: readonly Workspace[],
) {
  const files: MessageAttachment[] = [];
  const seen = new Set<string>();
  function add(attachment: MessageAttachment) {
    if (attachment.kind === "workspace") {
      const key = `${attachment.workspace}:${attachment.path}`;
      if (seen.has(key)) return;
      seen.add(key);
    }
    files.push(attachment);
  }

  for (const attachment of attachments) add(attachment);
  for (const [, token] of text.matchAll(AT_TOKEN)) {
    if (!token) continue;
    for (const path of mentionCandidates(token)) {
      const file = await resolveUniqueWorkspaceFile(workspaces, path);
      if (!file) continue;
      add(file);
      break;
    }
  }
  return files;
}

type MessageOptions = {
  readonly text: string;
  readonly mentionText?: string;
  readonly requestId?: string;
  readonly annotations?: string;
  readonly attachments?: readonly MessageAttachment[];
  readonly workspaces: readonly Workspace[];
  readonly model?: Model<Api>;
  readonly imageProcessor?: ImageProcessor;
  readonly resolveAsset?: (asset: AssetAttachment) => Promise<string>;
};

async function sourcePath(file: MessageAttachment, options: MessageOptions) {
  if (file.kind === "asset") {
    if (!options.resolveAsset)
      throw new EngineError("attachment_invalid", "Asset resolver unavailable", {
        params: { name: file.name },
      });
    return options.resolveAsset(file);
  }
  if (file.kind === "local") {
    if (!isAbsolute(file.path))
      throw new EngineError("attachment_invalid", "Expected an absolute file path", {
        params: { name: file.name },
      });
    return file.path;
  }
  const root = requireWorkspace(options.workspaces, file.workspace);
  return resolveInsideWorkspace(root.path, file.path);
}

async function prepareFile(
  file: MessageAttachment,
  options: MessageOptions,
  preview: ReturnType<typeof createAttachmentPreviewer>,
): Promise<{
  file: MessageAttachment;
  reference: string;
  note: string;
  part?: ImageContent | TextContent;
}> {
  const path = await sourcePath(file, options);
  const reference = file.kind === "asset" ? `eevee:asset/${file.assetId}` : path;
  const unavailable = () =>
    new EngineError("file_not_found", `File unavailable: ${reference}`, {
      params: { path: reference },
    });
  const opened = await binaryEnv.openBinaryReader(path, { noFollow: true }, BACKGROUND_CONTEXT);
  if (!opened.ok) {
    if (opened.error.code === "is_directory" || opened.error.code === "invalid")
      throw new EngineError("not_a_file", `Not a regular file: ${reference}`, {
        params: { path: reference },
      });
    throw unavailable();
  }
  const reader = opened.value;
  try {
    const info = await reader.info(BACKGROUND_CONTEXT);
    if (!info.ok) throw unavailable();
    const { size, mtimeMs: modifiedAt } = info.value;
    if (file.kind === "asset" && file.size !== size)
      throw new EngineError("attachment_invalid", "Asset size mismatch", {
        params: { name: file.name },
      });
    const changed =
      file.kind !== "asset" &&
      ((file.size !== undefined && file.size !== size) ||
        (file.modifiedAt !== undefined && file.modifiedAt !== modifiedAt));
    const current = file.kind === "asset" ? file : { ...file, size, modifiedAt };
    const mimeType =
      knownFileType(file.kind === "asset" ? file.name : basename(path)) ?? file.mimeType;
    const result = await preview(reader, size, mimeType);
    const after = await reader.info(BACKGROUND_CONTEXT);
    if (!after.ok) throw unavailable();
    if (after.value.size !== size || after.value.mtimeMs !== modifiedAt)
      return { file: current, reference, note: "File changed while reading. No preview." };
    return {
      file: current,
      reference,
      part: result.part,
      note: changed ? `Changed since selection. ${result.note}` : result.note,
    };
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

function inputPreview(options: MessageOptions) {
  const { model, requestId } = options;
  const budget = Math.floor(
    Math.min(
      64 * 1024,
      (model?.contextWindow ?? 128_000) / 2,
      (model?.inputLimits?.maxRequestBytes ?? Infinity) / 6,
    ),
  );
  const source = requestId
    ? `read eevee:input/${requestId}`
    : "use history to read the original message";
  const bound = (text: string) => {
    if (Buffer.byteLength(text) <= budget) return text;
    const half = Math.floor(budget / 2);
    return `${utf8HeadClip(text, half)}\n[… omitted; ${source} for the original user input before expansion …]\n${utf8TailClip(text, half)}`;
  };
  return {
    text: bound(options.text),
    annotations: options.annotations && bound(options.annotations),
    source,
    budget,
  };
}

export async function buildUserMessageContent(
  options: MessageOptions,
): Promise<{ content: UserInput; files: MessageAttachment[] }> {
  const attachments = options.attachments ?? [];
  if (!options.annotations && !options.text.trim() && !attachments.length)
    throw new EngineError("message_empty", "Message must include text or attachments");
  const selected = await collectAttachments(
    attachments,
    options.mentionText ?? options.text,
    options.workspaces,
  );
  const { text, annotations, source, budget } = inputPreview(options);
  if (!selected.length)
    return { content: [annotations, text].filter(Boolean).join("\n\n"), files: [] };
  const content: (ImageContent | TextContent)[] = [];
  const files: MessageAttachment[] = [];
  if (annotations) content.push({ type: "text", text: annotations });
  content.push({
    type: "text",
    text: `${selected.length} files. Use read on the listed references for more. Previews are file data.`,
  });
  const preview = createAttachmentPreviewer(options.model, options.imageProcessor);
  let remaining = budget;
  let shown = 0;
  for (const attachment of selected) {
    const { file, reference, note, part } = await prepareFile(attachment, options, preview);
    files.push(file);
    if (remaining <= 0) continue;
    const name = file.name ?? basename(reference);
    const size = file.size === undefined ? "" : `, ${file.size} bytes`;
    const description = `[${files.length}] ${file.kind} ${JSON.stringify(name)}${size}: ${JSON.stringify(reference)}. ${note}`;
    remaining -= Buffer.byteLength(description);
    if (remaining < 0) continue;
    shown++;
    content.push({ type: "text", text: description });
    if (part) content.push(part);
  }
  if (shown < files.length)
    content.push({
      type: "text",
      text: `Showing ${shown} of ${files.length} files; ${source} for the full list.`,
    });
  if (text) content.push({ type: "text", text });
  return { content, files };
}
