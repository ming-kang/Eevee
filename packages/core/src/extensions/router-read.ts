import { ROOT_CONVERSATION_ID, type ToolDiagnostic, wrapTool } from "@earendil-works/pi-durable";
import { createReadTool, type ReadToolInput } from "@earendil-works/pi-durable/tools";
import { DEFAULT_MAX_BYTES, truncateHead, utf8HeadClip } from "@eevee/agent";
import { guidePath, parseEeveeRef } from "@eevee/protocol";
import { guideText } from "../guides.ts";
import { routerMessage } from "../history/read.ts";
import type { RouterHistoryAccess } from "../history/records.ts";

export function wrapRouterRead(genui: () => boolean, getIndex?: RouterHistoryAccess) {
  return wrapTool(createReadTool(), (files) => ({
    ...files,
    description: `${files.description} Read a past message (eevee:m-42) using its URI as the path.`,
    async execute(args, api, context) {
      const guide = guidePath(args.path);
      const ref = parseEeveeRef(args.path);
      if (guide === undefined && ref?.kind !== "message") return files.execute(args, api, context);
      if (api.conversationId !== ROOT_CONVERSATION_ID)
        throw new Error("Router resources are unavailable.");
      if (guide !== undefined) {
        if (!genui()) throw new Error("GenUI is turned off in Settings. Reply in Markdown.");
        return resourceLines(guideText(guide), args);
      }
      if (ref?.kind !== "message") return files.execute(args, api, context);
      if (!getIndex) throw new Error("History is unavailable.");
      const message = routerMessage(await getIndex(context), ref.entryId);
      return resourceLines(message.text, args);
    },
  }));
}

export function resourceLines(text: string, { path, offset = 1, limit }: ReadToolInput) {
  const lines = text.split("\n");
  const start = Math.max(0, Math.trunc(offset) - 1);
  if (start >= lines.length) throw new Error(`Offset beyond end of text (${lines.length} lines).`);
  const selected = lines.slice(start, limit === undefined ? undefined : start + Math.max(0, limit));
  const page = truncateHead(selected.join("\n"));
  const diagnostics: ToolDiagnostic[] = [];
  let content = page.content;
  if (page.outputLines === 0 && page.truncated) {
    content = utf8HeadClip(selected[0] ?? "", DEFAULT_MAX_BYTES);
    diagnostics.push({
      severity: "warn",
      code: "truncated",
      message: `Line too long. Use history read with range=${path} for character pagination.`,
    });
  } else if (start + selected.length < lines.length || page.truncated) {
    diagnostics.push({
      severity: "info",
      code: "truncated",
      message: `Continue with offset=${start + Math.min(page.outputLines, selected.length) + 1}.`,
    });
  }
  return {
    output: [{ type: "text" as const, text: content }],
    structuredOutput: content,
    diagnostics,
  };
}
