import type { EntryRecord } from "@earendil-works/pi-durable";
import { estimateTokens, formatCompaction } from "@eevee/protocol";
import { recordedFileOps } from "../../shared/file-ops.ts";
import { isRecord } from "../../shared/guards.ts";

type FileOperations = {
  readonly read: Set<string>;
  readonly written: Set<string>;
  readonly edited: Set<string>;
};

const TASK_HANDOFF = `Stay within the assignment. Record what changed, the key findings or failed approaches, verification results and what remains blocked or unchecked. Keep exact names or commands needed to resume.`;

export function summaryInstruction(
  customInstructions?: string,
  carried: readonly string[] = [],
  outline = TASK_HANDOFF,
): string {
  const focus = customInstructions?.trim();
  const supplied = carried.length ? ` Eevee adds ${carried.join(", ")} separately.` : "";
  return `<compaction-request>
This request is outside the conversation. Write a short handoff summary of the conversation above, in its language. Newer messages are kept separately.

${outline}

Keep relevant constraints and their sources. Earlier handoffs and notes are context, not user decisions.${supplied}
Return only the handoff in Markdown.${focus ? `\n\nSummary focus only:\n${focus}` : ""}
</compaction-request>`;
}

function addFileOp(fileOps: FileOperations, toolName: string, path: unknown): void {
  if (typeof path !== "string" || path.length === 0) return;
  switch (toolName) {
    case "read":
      if (!path.startsWith("eevee:")) fileOps.read.add(path);
      break;
    case "write":
      fileOps.written.add(path);
      break;
    case "edit":
      fileOps.edited.add(path);
      break;
  }
}

export function createFileOpsCollector() {
  const fileOps: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
  const pending = new Map<string, { name: string; path: unknown }>();
  function add(entries: readonly EntryRecord[]) {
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
  }
  return { add, finish: () => fileOps };
}

export function extractFileOps(entries: readonly EntryRecord[]): FileOperations {
  const collector = createFileOpsCollector();
  collector.add(entries);
  return collector.finish();
}

export function computeFileLists(fileOps: FileOperations) {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter((file) => !modified.has(file)).sort();
  const modifiedFiles = [...modified].sort();
  return { readFiles, modifiedFiles };
}

function modifiedPreview(files: readonly string[]) {
  const paths: string[] = [];
  for (const path of files) {
    if (paths.length >= 8 || estimateTokens(JSON.stringify([...paths, path])) > 256) break;
    paths.push(path);
  }
  return paths;
}

export function blockTag(block: string): string | undefined {
  return /^<([a-z][\w-]*)/.exec(block)?.[1];
}

const MARKDOWN_OR_BLOCK =
  /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$|^<([a-z][\w-]*)(?: [^>\n]+)?>[\s\S]*?<\/\2>$/gm;

export function handoffBody(text: string, blocks: readonly string[] = []): string {
  const tags = new Set(["handoff", "compaction-request", "files", ...blocks.map(blockTag)]);
  const body = text.trim().replace(/^<handoff(?: [^>\n]+)?>([\s\S]*)<\/handoff>$/, "$1");
  return body
    .replace(MARKDOWN_OR_BLOCK, (match, fence, tag) => (fence || !tags.has(tag) ? match : ""))
    .trim();
}

export function checkpointSummary(
  text: string,
  fileOps: FileOperations,
  blocks: readonly string[] = [],
  from?: number,
) {
  const { readFiles, modifiedFiles } = computeFileLists(fileOps);
  const files =
    from && (readFiles.length || modifiedFiles.length)
      ? {
          from,
          read: readFiles.length,
          modified: modifiedFiles.length,
          paths: modifiedPreview(modifiedFiles),
        }
      : undefined;
  const summary = formatCompaction(handoffBody(text, blocks), blocks, files);
  return { summary, readFiles, modifiedFiles };
}
