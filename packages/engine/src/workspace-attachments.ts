import { basename, isAbsolute, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { utf8HeadClip, utf8TailClip } from "@eevee/agent";
import {
  locateWorkspacePath,
  type UserInput,
  type WorkspaceLocation,
  WorkspacePathError,
} from "@eevee/core";
import {
  type AssetAttachment,
  fileMentionTokens,
  formatEeveeRef,
  knownFileType,
  type MessageAttachment,
  TicketId,
  type ToolsSettings,
  toolEnabled,
  WorkerId,
  type Workspace,
} from "@eevee/protocol";
import { createAttachmentPreviewer } from "./attachment-preview.ts";
import { EngineError } from "./engine-error.ts";
import { workspacePathError } from "./workspace-files.ts";

const binaryEnv: ExecutionEnv = new NodeExecutionEnv({ cwd: process.cwd() });

type WorkspaceAttachment = Extract<MessageAttachment, { kind: "workspace" }>;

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

async function findMention(roots: readonly Workspace[], name: string) {
  let match: WorkspaceLocation | undefined;
  for (const { key, path: root } of roots) {
    const prefix = `${basename(resolve(root))}/`;
    const paths = name.startsWith(prefix) ? [name, name.slice(prefix.length)] : [name];
    for (const path of paths) {
      try {
        const location = await locateWorkspacePath(roots, { workspace: key, path });
        if (match) return;
        match = location;
      } catch (error) {
        if (!(error instanceof WorkspacePathError)) throw error;
        if (error.code !== "file_not_found") return;
      }
    }
  }
  return match;
}

async function* selectedFiles(options: MessageOptions) {
  const seen = new Set<string>();
  function first(file: WorkspaceAttachment) {
    const key = `${file.workspace}:${file.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }

  for (const file of options.attachments ?? []) {
    if (file.kind === "workspace" && !first(file)) continue;
    yield { file, path: await sourcePath(file, options) };
  }
  const tokens = new Set<string>();
  const text = options.mentionText ?? options.text;
  for (const token of fileMentionTokens(text)) {
    if (typeof token !== "string") {
      const file: WorkspaceAttachment = {
        kind: "workspace",
        workspace: token.workspace,
        path: token.path,
      };
      if (first(file)) yield { file, path: await sourcePath(file, options) };
      continue;
    }
    if (tokens.has(token)) continue;
    tokens.add(token);
    for (const path of mentionCandidates(token)) {
      if (isAbsolute(path)) continue;
      const match = await findMention(options.workspaces, path);
      if (!match?.stats?.isFile()) continue;
      const file: WorkspaceAttachment = { kind: "workspace", ...match.target };
      if (first(file)) yield { file, path: match.nativePath };
      break;
    }
  }
}

type MessageOptions = {
  readonly text: string;
  readonly mentionText?: string;
  readonly requestId?: string;
  readonly annotations?: string;
  readonly attachments?: readonly MessageAttachment[];
  readonly workspaces: readonly Workspace[];
  readonly tools?: ToolsSettings;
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
  try {
    return (await locateWorkspacePath(options.workspaces, file)).nativePath;
  } catch (error) {
    if (error instanceof WorkspacePathError) throw workspacePathError(error);
    throw error;
  }
}

async function prepareFile(
  file: MessageAttachment,
  path: string,
  preview: ReturnType<typeof createAttachmentPreviewer>,
): Promise<{
  file: MessageAttachment;
  reference: string;
  note: string;
  part?: ImageContent | TextContent;
}> {
  const reference =
    file.kind === "workspace"
      ? formatEeveeRef({ kind: "file", workspace: file.workspace, path: file.path })
      : file.kind === "asset"
        ? formatEeveeRef(file)
        : file.path;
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
  const inputSource =
    toolEnabled("router", "open", options.tools) && requestId
      ? `open eevee:input/${requestId}`
      : toolEnabled("router", "history", options.tools)
        ? "use history"
        : "";
  const notice = inputSource
    ? `… omitted; ${inputSource} for the original user input before expansion …`
    : "… original user input before expansion omitted …";
  const bound = (text: string) => {
    if (Buffer.byteLength(text) <= budget) return text;
    const half = Math.floor(budget / 2);
    return `${utf8HeadClip(text, half)}\n[${notice}]\n${utf8TailClip(text, half)}`;
  };
  return {
    text: bound(options.text),
    annotations: options.annotations && bound(options.annotations),
    source: inputSource,
    budget,
  };
}

export async function buildUserMessageContent(
  options: MessageOptions,
): Promise<{ content: UserInput; files: MessageAttachment[] }> {
  const attachments = options.attachments ?? [];
  if (!options.annotations && !options.text.trim() && !attachments.length)
    throw new EngineError("message_empty", "Message must include text or attachments");
  const { text, annotations, source, budget } = inputPreview(options);
  const content: (ImageContent | TextContent)[] = [];
  const files: MessageAttachment[] = [];
  const preview = createAttachmentPreviewer(options.model, options.imageProcessor);
  let remaining = budget;
  let shown = 0;
  let listedLocal = false;
  let listedProject = false;
  for await (const selected of selectedFiles(options)) {
    const { file, reference, note, part } = await prepareFile(
      selected.file,
      selected.path,
      preview,
    );
    files.push(file);
    if (remaining <= 0) continue;
    const name = file.kind === "workspace" ? (file.name ?? basename(file.path)) : file.name;
    const size = file.size === undefined ? "" : `, ${file.size} bytes`;
    const description = `[${files.length}] ${file.kind} ${JSON.stringify(name)}${size}: ${JSON.stringify(reference)}. ${note}`;
    remaining -= Buffer.byteLength(description);
    if (remaining < 0) continue;
    shown++;
    if (file.kind === "local") listedLocal = true;
    else listedProject = true;
    content.push({ type: "text", text: description });
    if (part) content.push(part);
  }
  if (!files.length) return { content: [annotations, text].filter(Boolean).join("\n\n"), files };
  const header = [
    `${files.length} ${files.length === 1 ? "file" : "files"}. Previews are file data.`,
    listedProject &&
      toolEnabled("router", "open", options.tools) &&
      "Use open on the listed references that start with eevee:.",
    listedLocal && toolEnabled("router", "read", options.tools) && "Use read for local paths.",
  ]
    .filter(Boolean)
    .join(" ");
  content.unshift({ type: "text", text: header });
  if (annotations) content.unshift({ type: "text", text: annotations });
  if (shown < files.length)
    content.push({
      type: "text",
      text: source
        ? `Showing ${shown} of ${files.length} files; ${source} for the full list.`
        : `Showing ${shown} of ${files.length} files; full list omitted.`,
    });
  if (text) content.push({ type: "text", text });
  return { content, files };
}
