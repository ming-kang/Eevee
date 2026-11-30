import type { ConversationRef, EntryRecordPayload } from "@eevee/protocol";
import { api } from "./api.ts";
import { buildDisplayItems, parseLiveDoc } from "./transcript.ts";

export async function fetchAllConversationEntries(
  projectId: string,
  ref: ConversationRef,
  signal?: AbortSignal,
): Promise<EntryRecordPayload[]> {
  const all: EntryRecordPayload[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listEntries(projectId, ref, {
      order: "ascending",
      limit: 500,
      ...(cursor === undefined ? {} : { cursor }),
      ...(signal === undefined ? {} : { signal }),
    });
    all.push(...page.entries);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return all;
}

export function formatTranscriptMarkdown(
  entries: readonly EntryRecordPayload[],
  title: string,
): string {
  const items = buildDisplayItems(entries, parseLiveDoc(undefined));
  const lines: string[] = [`# ${title}`, ""];

  for (const item of items) {
    switch (item.kind) {
      case "user": {
        const text = item.text.trim();
        if (text) {
          lines.push("## User", "", text, "");
        }
        break;
      }
      case "assistant": {
        const text = item.text.trim();
        if (text) {
          lines.push("## Assistant", "", text, "");
        }
        break;
      }
      case "compaction": {
        lines.push("---", "", "*Context compacted*", "");
        if (item.summary.trim()) {
          lines.push("```", item.summary.trim(), "```", "");
        }
        break;
      }
      case "reset": {
        lines.push("---", "", "*Context cleared*", "");
        break;
      }
      default:
        break;
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function downloadTextFile(
  filename: string,
  content: string,
  mimeType = "text/markdown",
): void {
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
