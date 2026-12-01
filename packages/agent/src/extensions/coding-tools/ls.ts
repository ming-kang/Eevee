import { defineTool, type ToolDiagnostic } from "@earendil-works/pi-durable";
import { arr, bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult } from "../../shared/truncate.ts";
import { formatTruncatedListing } from "./listings.ts";

const DEFAULT_LIMIT = 500;

const lsStructuredOutput = obj({
  entries: arr(str()),
  truncated: bool(),
  entryLimitReached: opt(num()),
});

export type LsToolDetails = {
  readonly truncation?: TruncationResult;
  readonly entryLimitReached?: number;
};

function errorResult(text: string, code: string) {
  return {
    output: [{ type: "text" as const, text }],
    isError: true,
    diagnostics: [{ severity: "error" as const, code, message: text }],
  };
}

export const lsTool = withToolPromptMeta(
  defineTool({
    name: "ls",
    description:
      "List directory contents. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to 500 entries or 50KB (whichever is hit first).",
    parameters: obj({
      path: opt(str({ description: "Directory to list (default: current directory)" })),
      limit: opt(
        int({ minimum: 1, description: "Maximum number of entries to return (default: 500)" }),
      ),
    }),
    replay: "safe",
    structuredOutputSchema: lsStructuredOutput,
    execute: async (args, api, context) => {
      const env = api.env;
      if (env === undefined) {
        return errorResult(
          "This tool needs a workspace environment, which this conversation does not have.",
          "no_env",
        );
      }
      const effectiveLimit = Math.max(1, Math.floor(args.limit ?? DEFAULT_LIMIT));
      const resolved = await env.absolutePath(args.path ?? ".", context);
      if (!resolved.ok) return errorResult(resolved.error.message, resolved.error.code);
      const info = await env.fileInfo(resolved.value, context);
      if (!info.ok) return errorResult(`Path not found: ${resolved.value}`, info.error.code);
      if (info.value.kind !== "directory") {
        return errorResult(`Not a directory: ${resolved.value}`, "not_a_directory");
      }
      const listing = await env.listDir(resolved.value, context);
      if (!listing.ok) {
        return errorResult(`Cannot read directory: ${listing.error.message}`, listing.error.code);
      }

      const names = [...listing.value].sort((a, b) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
      );
      const entries: string[] = [];
      let entryLimitReached = false;
      for (const entry of names) {
        if (entries.length >= effectiveLimit) {
          entryLimitReached = true;
          break;
        }
        entries.push(entry.kind === "directory" ? `${entry.name}/` : entry.name);
      }

      if (entries.length === 0) {
        return {
          output: [{ type: "text" as const, text: "(empty directory)" }],
          structuredOutput: { entries: [], truncated: false },
        };
      }
      const notices: string[] = [];
      const diagnostics: ToolDiagnostic[] = [];
      if (entryLimitReached) {
        const message = `${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`;
        notices.push(message);
        diagnostics.push({ severity: "info", code: "entry_limit", message });
      }
      const { text, truncation } = formatTruncatedListing(entries, notices);
      if (truncation.truncated) {
        diagnostics.push({
          severity: "info",
          code: "truncated",
          message: `${formatSize(DEFAULT_MAX_BYTES)} limit reached`,
        });
      }
      const details: LsToolDetails = {
        ...(entryLimitReached ? { entryLimitReached: effectiveLimit } : {}),
        ...(truncation.truncated ? { truncation } : {}),
      };
      return {
        output: [{ type: "text" as const, text }],
        structuredOutput: {
          entries,
          truncated: truncation.truncated,
          ...(entryLimitReached ? { entryLimitReached: effectiveLimit } : {}),
        },
        ...(Object.keys(details).length > 0 ? { details } : {}),
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
      };
    },
  }),
  {
    promptSnippet: "List directory contents",
    promptGuidelines: [
      "Use ls to orient in a directory; it lists entries alphabetically with a '/' suffix for directories.",
    ],
  },
);
