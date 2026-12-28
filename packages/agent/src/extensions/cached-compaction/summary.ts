import type { EntryRecord } from "@earendil-works/pi-durable";
import { estimateTokens, guidePath, parseEeveeRef } from "@eevee/protocol";
import { recordedFileOps } from "../../shared/file-ops.ts";
import { isRecord } from "../../shared/guards.ts";

type FileOperations = {
  readonly read: Set<string>;
  readonly written: Set<string>;
  readonly edited: Set<string>;
};

type CompactionFileLists = {
  readonly readFiles: string[];
  readonly modifiedFiles: string[];
};

const TASK_HANDOFF = `## Current State
The assignment's scope and remaining acceptance criteria. Distinguish your work from the wider project, and actual changes from plans.

## Decisions & Failed Approaches
Key findings, what failed and why. Keep exact paths, symbols, commands or errors needed to resume without repeating work.

## Verification
Checks run and actual results. Distinguish implemented from verified, started from finished. Note missing checks.

## Continuation
Where work stopped, blockers, and what remains to finish the assignment.`;

export function summaryInstruction(
  customInstructions?: string,
  carried: readonly string[] = [],
  outline = TASK_HANDOFF,
): string {
  const focus = customInstructions?.trim()
    ? `\n\nAdditional focus from the user:\n${customInstructions.trim()}`
    : "";
  const blocks =
    carried.length > 0
      ? ` The ${carried.map((tag) => `<${tag}>`).join(", ")} blocks are added before your summary verbatim; do not restate them.`
      : "";
  return `Stop working on the current task. Do not call any tools.

Write a handoff summary of the conversation above. More recent messages are retained separately.

Carry forward still-relevant constraints and corrections from earlier handoffs.${blocks} File lists are supplied separately. Do not copy source code, file contents or routine output.

${outline}

Return only these sections as plain Markdown, starting with the first heading. Keep them concise and omit empty ones.${focus}`;
}

function addFileOp(fileOps: FileOperations, toolName: string, path: unknown): void {
  if (typeof path !== "string" || path.length === 0) return;
  switch (toolName) {
    case "read": {
      if (parseEeveeRef(path)?.kind !== "message" && guidePath(path) === undefined)
        fileOps.read.add(path);
      break;
    }
    case "write":
      fileOps.written.add(path);
      break;
    case "edit":
      fileOps.edited.add(path);
      break;
  }
}

export function extractFileOps(entries: readonly EntryRecord[]): FileOperations {
  const fileOps: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
  const pending = new Map<string, { name: string; path: unknown }>();
  for (const entry of entries) {
    for (const message of entry.model ?? []) {
      if (message.role === "assistant" && message.stopReason === "toolUse") {
        for (const block of message.content) {
          if (block.type === "toolCall" && isRecord(block.arguments)) {
            pending.set(block.id, { name: block.name, path: block.arguments.path });
          }
        }
      } else if (message.role === "toolResult") {
        const call = pending.get(message.toolCallId);
        pending.delete(message.toolCallId);
        if (message.toolName === "codemode") {
          for (const op of recordedFileOps(message.details)) addFileOp(fileOps, op.name, op.path);
        }
        if (!message.isError && call?.name === message.toolName) {
          addFileOp(fileOps, call.name, call.path);
        }
      }
    }
  }
  return fileOps;
}

export function computeFileLists(fileOps: FileOperations): CompactionFileLists {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter((file) => !modified.has(file)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles, modifiedFiles };
}

const MAX_FILE_LIST_TOKENS = 1024;

function fileSection(
  tag: "read-files" | "modified-files",
  paths: readonly string[],
  budget: number,
): { text: string; tokens: number } {
  if (paths.length === 0) return { text: "", tokens: 0 };
  const open = `<${tag}>\n`;
  const close = `\n</${tag}>`;
  let tokens = estimateTokens(open) + estimateTokens(close);
  const included: string[] = [];
  for (let index = 0; index < paths.length; index++) {
    const path = paths[index] as string;
    const remaining = paths.length - index - 1;
    const lineTokens = estimateTokens(`${path}\n`);
    const markerTokens = remaining > 0 ? estimateTokens(`(+${remaining} more)\n`) : 0;
    if (tokens + lineTokens + markerTokens > budget) break;
    included.push(path);
    tokens += lineTokens;
  }
  const omitted = paths.length - included.length;
  const lines = omitted > 0 ? [...included, `(+${omitted} more)`] : included;
  const text = `${open}${lines.join("\n")}${close}`;
  return { text, tokens: estimateTokens(text) };
}

function formatFileOperations(
  readFiles: readonly string[],
  modifiedFiles: readonly string[],
): string {
  const gap = readFiles.length && modifiedFiles.length ? estimateTokens("\n\n") : 0;
  const budget = MAX_FILE_LIST_TOKENS - gap;
  const readFloor = fileSection("read-files", readFiles, 0).tokens;
  const modified = fileSection("modified-files", modifiedFiles, budget - readFloor);
  const read = fileSection("read-files", readFiles, budget - modified.tokens);
  return [read.text, modified.text].filter(Boolean).join("\n\n");
}

export function blockTag(block: string): string | undefined {
  return /^<([a-z][\w-]*)/.exec(block)?.[1];
}

function withoutBlocks(text: string, tags: readonly string[]): string {
  return tags.reduce(
    (rest, tag) => rest.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, "g"), ""),
    text,
  );
}

export function handoffBody(text: string, blocks: readonly string[] = []): string {
  const tags = [
    "read-files",
    "modified-files",
    ...blocks.flatMap((block) => blockTag(block) ?? []),
  ];
  const own = withoutBlocks(text, tags);
  const wrapped = own.replace(/<\/?handoff(?:\s[^>]*)?>/g, "");
  return withoutBlocks(own, ["handoff"]).trim() || wrapped.trim();
}

export function checkpointSummary(
  text: string,
  fileOps: FileOperations,
  blocks: readonly string[] = [],
): { summary: string; readFiles: string[]; modifiedFiles: string[] } {
  const { readFiles, modifiedFiles } = computeFileLists(fileOps);
  const operations = formatFileOperations(readFiles, modifiedFiles);
  const content = [...blocks, handoffBody(text, blocks), operations].filter(Boolean).join("\n\n");
  const summary = `<handoff source="eevee">\n${content}\n</handoff>`;
  return { summary, readFiles, modifiedFiles };
}
