import type { EntryRecord } from "@earendil-works/pi-durable";
import { estimateTokens, formatCompaction, formatEeveeRef, parseEeveeRef } from "@eevee/protocol";
import { recordedFileOps } from "../../shared/file-ops.ts";
import { isRecord } from "../../shared/guards.ts";

export type Checkpoint = {
  readonly blocks: readonly string[];
  readonly outline?: string;
  readonly includeFiles?: boolean;
  readonly quote?: { readonly attribution: string; readonly text: string } | undefined;
};

type FileOperations = {
  readonly read: Set<string>;
  readonly written: Set<string>;
  readonly edited: Set<string>;
};

const TASK_HANDOFF = `Help your future self resume the assignment without repeating work. Keep the latest scope and constraints, what changed, what the evidence established or ruled out, and where to pick up. Preserve exact details needed for the next step, including anything still running or awaiting verification.`;

export function summaryInstruction(
  customInstructions?: string,
  carried: readonly string[] = [],
  outline = TASK_HANDOFF,
): string {
  const focus = customInstructions?.trim();
  const supplied = carried.length ? ` Eevee adds ${carried.join(", ")} separately.` : "";
  return `<compaction-request>
This request is outside the conversation. Write a short summary of the conversation above in its language, as of this point.

${outline}

Rewrite any earlier summary in light of the conversation. Keep what still matters. Newer messages follow verbatim.
Preserve relevant constraints, reasons for decisions and their sources. Earlier summaries and notes are context, not user decisions.${supplied}
Return only the summary in Markdown.${focus ? `\n\nSummary focus only:\n${focus}` : ""}
</compaction-request>`;
}

function addFileOp(fileOps: FileOperations, toolName: string, input: unknown): void {
  if (typeof input !== "string" || input.length === 0) return;
  let path = input;
  if (input.startsWith("eevee:")) {
    const ref = parseEeveeRef(input);
    if (ref?.kind !== "file" || !ref.workspace || !ref.path) return;
    path = formatEeveeRef({ kind: "file", workspace: ref.workspace, path: ref.path });
  }
  switch (toolName) {
    case "read":
      fileOps.read.add(path);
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
  fileOps: FileOperations | undefined,
  { blocks, includeFiles = true, quote }: Checkpoint = { blocks: [] },
) {
  const { readFiles, modifiedFiles } = fileOps
    ? computeFileLists(fileOps)
    : { readFiles: [], modifiedFiles: [] };
  const files =
    includeFiles && (readFiles.length || modifiedFiles.length)
      ? {
          read: readFiles.length,
          modified: modifiedFiles.length,
          paths: modifiedPreview(modifiedFiles),
        }
      : undefined;
  let recap = handoffBody(text, blocks);
  if (quote && !recap.includes(quote.text)) {
    const quoted = quote.text.replace(/^/gm, "> ");
    if (!recap.includes(quoted)) recap += `\n\n${quote.attribution}\n${quoted}`;
  }
  const summary = formatCompaction(recap, blocks, files);
  return { summary, readFiles, modifiedFiles };
}
