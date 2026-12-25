import { isUtf8 } from "node:buffer";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { fitImages } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { type ImageProcessor, imageLimits } from "@earendil-works/pi-durable/tools";
import type { UserInput } from "@eevee/core";
import {
  type FilePartSource,
  filePartText,
  knownFileType,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { resolveInsideWorkspace } from "./workspace-files.ts";

const binaryEnv: ExecutionEnv = new NodeExecutionEnv({ cwd: process.cwd() });

function createLazyImageProcessor(): ImageProcessor {
  let pending: Promise<ImageProcessor> | undefined;
  return {
    prepare: async (bytes, mimeType, limits) => {
      pending ??= createNodePiImages();
      return (await pending).prepare(bytes, mimeType, limits);
    },
  };
}

const defaultImageProcessor = createLazyImageProcessor();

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
  workspaces: readonly string[],
  token: string,
): Promise<WorkspaceAttachment | undefined> {
  let hit: WorkspaceAttachment | undefined;
  for (const [workspace, root] of workspaces.entries()) {
    const prefix = `${basename(resolve(root))}/`;
    const paths = [token];
    if (token.startsWith(prefix)) {
      const relative = token.slice(prefix.length);
      if (workspaces.length > 1) paths.unshift(relative);
      else paths.push(relative);
    }
    for (const path of paths) {
      const file = await resolveInsideWorkspace(root, path)
        .then((abs) => stat(abs))
        .catch(() => undefined);
      if (!file?.isFile()) continue;
      if (hit) return;
      hit = { kind: "workspace", workspace, path };
      break;
    }
  }
  return hit;
}

async function collectAttachments(
  attachments: readonly MessageAttachment[],
  text: string,
  workspaces: readonly string[],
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
    if (files.length === MAX_MESSAGE_ATTACHMENTS) break;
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

function sniffMime(name: string, bytes: Uint8Array): string {
  return knownFileType(name) ?? (isUtf8(bytes) ? "text/plain" : "application/octet-stream");
}

function checkSize(name: string, size: number) {
  if (size > MAX_ATTACHMENT_BYTES)
    throw new EngineError(
      "attachment_too_large",
      `Attachment "${name}" exceeds ${MAX_ATTACHMENT_BYTES} bytes`,
      { params: { name, limitMb: MAX_ATTACHMENT_BYTES / (1024 * 1024) } },
    );
}

async function readAttachment(attachment: MessageAttachment, workspaces: readonly string[]) {
  if (attachment.kind === "inline") {
    const data = attachment.data.replace(/\s+/g, "");
    if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new EngineError("attachment_invalid", "Attachment data must be valid base64", {
        params: { name: attachment.name ?? "file" },
      });
    }
    const size = Buffer.byteLength(data, "base64");
    checkSize(attachment.name ?? "file", size);
    return toContentPart({ ...attachment, data, size });
  }

  const { workspace, path } = attachment;
  const root = workspaces[workspace];
  if (root === undefined)
    throw new EngineError("workspace_not_found", `Unknown workspace index ${workspace}`);
  const abs = await resolveInsideWorkspace(root, path);
  const opened = await binaryEnv.openBinaryReader(abs, { noFollow: true }, BACKGROUND_CONTEXT);
  if (!opened.ok) {
    if (opened.error.code === "is_directory" || opened.error.code === "invalid") {
      throw new EngineError("not_a_file", `Workspace path is not a file: ${path}`, {
        params: { path },
      });
    }
    throw new EngineError("file_not_found", `Workspace file not found: ${path}`, {
      params: { path },
    });
  }
  try {
    const read = await opened.value.read(0, MAX_ATTACHMENT_BYTES + 1, BACKGROUND_CONTEXT);
    if (!read.ok) {
      throw new EngineError("file_not_found", `Workspace file not found: ${path}`, {
        params: { path },
      });
    }
    const bytes = Buffer.from(read.value);
    checkSize(path, bytes.length);
    return toContentPart({
      name: attachment.name ?? basename(abs),
      mimeType: attachment.mimeType ?? sniffMime(basename(abs), bytes),
      data: bytes.toString("base64"),
      size: bytes.length,
      path,
    });
  } finally {
    await opened.value.close(BACKGROUND_CONTEXT);
  }
}

function toContentPart(input: FilePartSource): TextContent | ImageContent {
  if (input.mimeType.startsWith("image/")) {
    return { type: "image", data: input.data, mimeType: input.mimeType };
  }
  return {
    type: "text",
    text: filePartText(input),
  };
}

export async function buildUserMessageContent(options: {
  readonly text: string;
  readonly annotations?: string;
  readonly attachments?: readonly MessageAttachment[];
  readonly workspaces: readonly string[];
  readonly model?: Model<Api>;
  readonly imageProcessor?: ImageProcessor;
}): Promise<UserInput> {
  const attachments = options.attachments ?? [];
  if (!options.annotations && options.text.trim().length === 0 && attachments.length === 0) {
    throw new EngineError("message_empty", "Message must include text or attachments");
  }
  if (attachments.length > MAX_MESSAGE_ATTACHMENTS) {
    throw new EngineError(
      "too_many_attachments",
      `At most ${MAX_MESSAGE_ATTACHMENTS} attachments are allowed`,
      { params: { limit: MAX_MESSAGE_ATTACHMENTS } },
    );
  }

  const files = await collectAttachments(attachments, options.text, options.workspaces);
  if (!files.length) return [options.annotations, options.text].filter(Boolean).join("\n\n");
  const parts = await Promise.all(files.map((file) => readAttachment(file, options.workspaces)));
  if (options.annotations) parts.unshift({ type: "text", text: options.annotations });
  if (options.text !== "") {
    parts.push({ type: "text", text: options.text });
  }
  if (!parts.some((part) => part.type === "image")) return parts;
  const fitted = await fitImages(
    parts,
    imageLimits(options.model),
    options.imageProcessor ?? defaultImageProcessor,
  );
  if (fitted.kind === "unchanged") return parts;
  const content: (TextContent | ImageContent)[] = [...fitted.content];
  if (fitted.notes.length > 0) content.push({ type: "text", text: fitted.notes.join("\n") });
  return content;
}
