import { defineTool, type ToolDiagnostic } from "@earendil-works/pi-durable";
import { arr, bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { DEFAULT_MAX_BYTES, formatSize } from "../../shared/truncate.ts";
import {
  errorResult,
  formatTruncatedListing,
  matchGlob,
  requireEnv,
  WALK_MAX_ENTRIES,
  walkFiles,
} from "./listings.ts";
import { nativeSearch } from "./native-search.ts";

const DEFAULT_LIMIT = 1000;

const findStructuredOutput = obj({
  paths: arr(str()),
  truncated: bool(),
  resultLimitReached: opt(num()),
});

export const findTool = withToolPromptMeta(
  defineTool({
    name: "find",
    description:
      "Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to 1000 results or 50KB (whichever is hit first).",
    parameters: obj({
      pattern: str({
        description:
          "Glob pattern relative to the search directory, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
      }),
      path: opt(str({ description: "Directory to search in (default: current directory)" })),
      limit: opt(int({ minimum: 1, description: "Maximum number of results (default: 1000)" })),
    }),
    replay: "safe",
    structuredOutputSchema: findStructuredOutput,
    execute: async (args, api, context) => {
      context.abortSignal?.throwIfAborted();
      const checked = requireEnv(api);
      if (!checked.ok) return checked.result;
      const { env } = checked;

      const effectiveLimit = Math.min(
        WALK_MAX_ENTRIES,
        Math.max(1, Math.floor(args.limit ?? DEFAULT_LIMIT)),
      );
      const root = await env.absolutePath(args.path || ".", context);
      const accepts = (path: string) => matchGlob(args.pattern, path);
      const native = root.ok
        ? await nativeSearch(
            env,
            root.value,
            "fd",
            ["--print0", "--hidden", "--no-require-git", "--exclude", ".git", "--", "."],
            accepts,
            effectiveLimit + 1,
            context,
          )
        : undefined;
      const listing =
        native === undefined || !root.ok
          ? await walkFiles(env, args.path ?? ".", context)
          : {
              ok: true as const,
              truncated: native.truncated && native.paths.length <= effectiveLimit,
              entries: await Promise.all(
                native.paths.slice(0, effectiveLimit + 1).map(async (path) => {
                  const fullPath = await env.joinPath([root.value, ...path.split("/")], context);
                  const info = fullPath.ok
                    ? await env.fileInfo(fullPath.value, context)
                    : undefined;
                  return { path, kind: info?.ok ? info.value.kind : "file" };
                }),
              ),
            };
      if (!listing.ok) return errorResult(listing.error, "walk_error");

      const matched: string[] = [];
      let resultLimitReached = false;
      for (const entry of listing.entries) {
        if (!accepts(entry.path)) continue;
        if (matched.length >= effectiveLimit) {
          resultLimitReached = true;
          break;
        }
        matched.push(entry.kind === "directory" ? `${entry.path}/` : entry.path);
      }

      if (matched.length === 0) {
        return {
          output: [{ type: "text" as const, text: "No files found matching pattern" }],
          structuredOutput: { paths: [], truncated: false },
          ...(listing.truncated
            ? {
                diagnostics: [
                  {
                    severity: "info" as const,
                    code: "listing_truncated",
                    message: "directory listing truncated before every entry was seen",
                  },
                ],
              }
            : {}),
        };
      }
      const notices: string[] = [];
      const diagnostics: ToolDiagnostic[] = [];
      if (resultLimitReached) {
        const message = `${effectiveLimit} results limit reached`;
        notices.push(message);
        diagnostics.push({ severity: "info", code: "result_limit", message });
      }
      if (listing.truncated) {
        const message = "directory listing truncated before every entry was seen";
        notices.push(message);
        diagnostics.push({ severity: "info", code: "listing_truncated", message });
      }
      const { text, truncation } = formatTruncatedListing(matched, notices);
      if (truncation.truncated) {
        diagnostics.push({
          severity: "info",
          code: "truncated",
          message: `${formatSize(DEFAULT_MAX_BYTES)} limit reached`,
        });
      }
      const details = {
        ...(resultLimitReached ? { resultLimitReached: effectiveLimit } : {}),
        ...(truncation.truncated ? { truncation } : {}),
      };
      return {
        output: [{ type: "text" as const, text }],
        structuredOutput: {
          paths: matched,
          truncated: truncation.truncated,
          ...(resultLimitReached ? { resultLimitReached: effectiveLimit } : {}),
        },
        ...(Object.keys(details).length > 0 ? { details } : {}),
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
      };
    },
  }),
  {
    promptSnippet: "Find files by glob pattern (respects .gitignore)",
    promptGuidelines: [
      "Use find to locate files by name or glob pattern (such as 'src/**/*.ts') rather than walking directories one level at a time; it respects .gitignore and truncates at 1000 results or 50KB.",
    ],
  },
);
