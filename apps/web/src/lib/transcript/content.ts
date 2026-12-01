import {
  type ExtractedToolCall,
  extractContentThinking,
  extractContentToolCalls,
  filePartInner,
  parseFilePart,
} from "@eevee/protocol";
import { isRecord } from "../object.ts";
import type { UserFilePart, UserImagePart } from "./types.ts";

export type { ExtractedToolCall };

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (isRecord(block) && block.type === "image") {
      parts.push("[image]");
    }
  }
  return parts.join("\n");
}

export function extractUserParts(content: unknown): {
  readonly text: string;
  readonly images: UserImagePart[];
  readonly files: UserFilePart[];
} {
  if (typeof content === "string") {
    const fileRef = parseFilePart(content);
    if (fileRef) {
      const inner = filePartInner(content);
      return {
        text: "",
        images: [],
        files: [{ ...fileRef, ...(inner === undefined ? {} : { content: inner }) }],
      };
    }
    return { text: content, images: [], files: [] };
  }
  if (!Array.isArray(content)) return { text: "", images: [], files: [] };
  const textParts: string[] = [];
  const images: UserImagePart[] = [];
  const files: UserFilePart[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      images.push({ data: block.data, mimeType: block.mimeType });
    } else if (block.type === "text" && typeof block.text === "string") {
      const fileRef = parseFilePart(block.text);
      if (fileRef) {
        const inner = filePartInner(block.text);
        files.push({ ...fileRef, ...(inner === undefined ? {} : { content: inner }) });
      } else {
        textParts.push(block.text);
      }
    }
  }
  return { text: textParts.join("\n"), images, files };
}

export function extractThinking(content: unknown): string {
  return extractContentThinking(content);
}

export function extractToolCalls(content: unknown): ExtractedToolCall[] {
  return extractContentToolCalls(content);
}

const DETAIL_KEYS = [
  "path",
  "file_path",
  "command",
  "query",
  "pattern",
  "target",
  "name",
  "title",
  "prompt",
  "message",
  "ticketId",
  "taskId",
];

function flatSnippet(val: string): string {
  const flat = val.replace(/\s+/g, " ").trim();
  return flat.length > 72 ? `${flat.slice(0, 71)}…` : flat;
}

export function formatToolLabel(name: string, args: Record<string, unknown>): string {
  if (name === "read" && typeof args.path === "string") {
    const offset = typeof args.offset === "number" ? `:${args.offset}` : "";
    return `${args.path}${offset}`;
  }
  if ((name === "bash" || name === "powershell") && typeof args.command === "string") {
    return args.command;
  }
  if ((name === "edit" || name === "write") && typeof args.path === "string") return args.path;
  if (name === "ticket" && typeof args.action === "string") {
    const action = args.action.trim();
    if (action === "todos") {
      const count = Array.isArray(args.todos) ? args.todos.length : undefined;
      return count !== undefined ? `ticket todos (${count})` : "ticket todos";
    }
    const target =
      typeof args.ticketId === "string" && args.ticketId.trim()
        ? args.ticketId.trim()
        : typeof args.title === "string" && args.title.trim()
          ? flatSnippet(args.title)
          : undefined;
    return target ? `ticket ${action} ${target}` : `ticket ${action}`;
  }
  for (const key of DETAIL_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return flatSnippet(val);
    }
  }
  return name;
}
