import { isUtf8 } from "node:buffer";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { UserInput } from "@eevee/core";
import {
  filePartText,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { imageHeaderIssue } from "./image-header.ts";
import { mimeForPath, resolveInsideWorkspace } from "./workspace-files.ts";

export type ResolvedFileMention = {
  readonly workspace: number;
  readonly path: string;
};

export type ReadWorkspaceFileResult = {
  readonly name: string;
  readonly mimeType: string;
  readonly data: string;
  readonly size: number;
};

const AT_TOKEN = /(^|\s)@("[^"]+"|[^\s@]+)/g;
const REF_TOKEN = /^[wt]\d+$/i;
const FILE_SCOPE_PREFIX = /^files?:/i;
const TRAILING_PUNCT = /[.,;:!?)\]]+$/;

function mentionCandidates(raw: string): string[] {
  const token = raw.replace(/^[./\\]+/, "").replaceAll("\\", "/");
  if (token === "" || REF_TOKEN.test(token)) return [];
  const out = [token];
  const unprefixed = token.replace(FILE_SCOPE_PREFIX, "");
  if (unprefixed !== token && unprefixed !== "") out.push(unprefixed);
  let trimmed = unprefixed;
  while (TRAILING_PUNCT.test(trimmed)) {
    trimmed = trimmed.replace(TRAILING_PUNCT, "");
    if (trimmed !== "") out.push(trimmed);
  }
  return [...new Set(out)];
}

async function resolveUniqueWorkspaceFile(
  workspaces: readonly string[],
  token: string,
): Promise<ResolvedFileMention | undefined> {
  const hits: ResolvedFileMention[] = [];
  const multi = workspaces.length > 1;
  for (const [workspace, root] of workspaces.entries()) {
    const prefixed = `${basename(resolve(root))}/`;
    const candidates = multi
      ? token.startsWith(prefixed)
        ? [token.slice(prefixed.length), token]
        : [token]
      : token.startsWith(prefixed)
        ? [token, token.slice(prefixed.length)]
        : [token];
    for (const candidatePath of candidates) {
      if (candidatePath.length === 0) continue;
      try {
        const abs = await resolveInsideWorkspace(root, candidatePath);
        const info = await stat(abs);
        if (info.isFile()) {
          hits.push({ workspace, path: candidatePath });
          break;
        }
      } catch {}
    }
  }
  return hits.length === 1 ? hits[0] : undefined;
}

export async function resolveFileMentions(
  text: string,
  workspaces: readonly string[],
): Promise<ResolvedFileMention[]> {
  if (!text.includes("@") || workspaces.length === 0) return [];
  const candidateGroups: string[][] = [];
  for (const match of text.matchAll(AT_TOKEN)) {
    const raw = match[2] ?? "";
    const token = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    const candidates = mentionCandidates(token);
    if (candidates.length > 0) candidateGroups.push(candidates);
  }
  if (candidateGroups.length === 0) return [];
  const resolved = await Promise.all(
    candidateGroups.map(async (candidates) => {
      for (const candidate of candidates) {
        const hit = await resolveUniqueWorkspaceFile(workspaces, candidate);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }),
  );
  const mentions: ResolvedFileMention[] = [];
  const seen = new Set<string>();
  for (const hit of resolved) {
    if (hit === undefined) continue;
    const key = `${hit.workspace}:${hit.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      mentions.push(hit);
    }
  }
  return mentions;
}

function sniffMime(filePath: string, bytes: Uint8Array): string {
  const guessed = mimeForPath(filePath);
  if (guessed !== "application/octet-stream") return guessed;
  return isUtf8(bytes) ? "text/plain" : guessed;
}

export async function readWorkspaceFile(
  workspaces: readonly string[],
  workspaceIndex: number,
  relPath: string,
): Promise<ReadWorkspaceFileResult> {
  const root = workspaces[workspaceIndex];
  if (root === undefined) {
    throw new EngineError(400, "invalid_workspace", `Unknown workspace index ${workspaceIndex}`);
  }
  const abs = await resolveInsideWorkspace(root, relPath);
  const info = await stat(abs).catch(() => {
    throw new EngineError(404, "file_not_found", `Workspace file not found: ${relPath}`);
  });
  if (!info.isFile()) {
    throw new EngineError(400, "invalid_path", `Workspace path is not a file: ${relPath}`);
  }
  if (info.size > MAX_ATTACHMENT_BYTES) {
    throw new EngineError(
      413,
      "attachment_too_large",
      `Attachment "${relPath}" exceeds ${MAX_ATTACHMENT_BYTES} bytes`,
    );
  }
  const bytes = await readFile(abs);
  return {
    name: basename(abs),
    mimeType: sniffMime(abs, bytes),
    data: bytes.toString("base64"),
    size: info.size,
  };
}

function decodeBase64Bytes(data: string): number {
  const clean = data.replace(/\s+/g, "");
  if (clean.length === 0 || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new EngineError(400, "invalid_attachment", "Attachment data must be valid base64");
  }
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return (clean.length / 4) * 3 - pad;
}

function toContentPart(input: {
  readonly name?: string;
  readonly mimeType: string;
  readonly data: string;
  readonly size: number;
  readonly path?: string;
}): TextContent | ImageContent {
  if (input.mimeType.startsWith("image/")) {
    const issue = imageHeaderIssue(input.mimeType, input.data);
    if (issue !== undefined) {
      return {
        type: "text",
        text: `[Image omitted: ${input.path ?? input.name ?? "attachment"} — ${issue}.]`,
      };
    }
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
}): Promise<UserInput> {
  const attachments = options.attachments ?? [];
  if (!options.annotations && options.text.trim().length === 0 && attachments.length === 0) {
    throw new EngineError(400, "invalid_request", "Message must include text or attachments");
  }
  if (attachments.length > MAX_MESSAGE_ATTACHMENTS) {
    throw new EngineError(
      400,
      "too_many_attachments",
      `At most ${MAX_MESSAGE_ATTACHMENTS} attachments are allowed`,
    );
  }

  const seenWorkspacePaths = new Set<string>();
  const pendingAttachments: Array<Promise<TextContent | ImageContent>> = [];

  for (const attachment of attachments) {
    if (attachment.kind === "inline") {
      const size = decodeBase64Bytes(attachment.data);
      if (size > MAX_ATTACHMENT_BYTES) {
        throw new EngineError(
          413,
          "attachment_too_large",
          `Attachment "${attachment.name ?? "file"}" exceeds ${MAX_ATTACHMENT_BYTES} bytes`,
        );
      }
      pendingAttachments.push(
        Promise.resolve(
          toContentPart({
            ...(attachment.name === undefined ? {} : { name: attachment.name }),
            mimeType: attachment.mimeType,
            data: attachment.data.replace(/\s+/g, ""),
            size,
          }),
        ),
      );
      continue;
    }

    const key = `${attachment.workspace}:${attachment.path}`;
    if (seenWorkspacePaths.has(key)) continue;
    seenWorkspacePaths.add(key);
    pendingAttachments.push(
      readWorkspaceFile(options.workspaces, attachment.workspace, attachment.path).then((file) =>
        toContentPart({
          name: attachment.name ?? file.name,
          mimeType: attachment.mimeType ?? file.mimeType,
          data: file.data,
          size: file.size,
          path: attachment.path,
        }),
      ),
    );
  }

  const [parts, mentions] = await Promise.all([
    Promise.all(pendingAttachments),
    resolveFileMentions(options.text, options.workspaces),
  ]);

  const mentionReads: Array<Promise<TextContent | ImageContent>> = [];
  let totalParts = parts.length;
  for (const mention of mentions) {
    if (totalParts >= MAX_MESSAGE_ATTACHMENTS) break;
    const key = `${mention.workspace}:${mention.path}`;
    if (seenWorkspacePaths.has(key)) continue;
    seenWorkspacePaths.add(key);
    totalParts += 1;
    mentionReads.push(
      readWorkspaceFile(options.workspaces, mention.workspace, mention.path).then((file) =>
        toContentPart({
          name: file.name,
          mimeType: file.mimeType,
          data: file.data,
          size: file.size,
          path: mention.path,
        }),
      ),
    );
  }
  if (mentionReads.length > 0) {
    parts.push(...(await Promise.all(mentionReads)));
  }

  if (parts.length === 0) return [options.annotations, options.text].filter(Boolean).join("\n\n");
  if (options.annotations) parts.unshift({ type: "text", text: options.annotations });
  if (options.text !== "") {
    parts.push({ type: "text", text: options.text });
  }
  return parts;
}
