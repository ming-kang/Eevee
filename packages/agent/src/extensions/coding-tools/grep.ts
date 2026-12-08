import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolDiagnostic } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { arr, bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { GrepMatchDetail, GrepToolDetails } from "@eevee/protocol";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { DEFAULT_MAX_BYTES, formatSize, truncateLine } from "../../shared/truncate.ts";
import {
  compileGlob,
  errorResult,
  formatTruncatedListing,
  requireEnv,
  WALK_MAX_ENTRIES,
  walkFiles,
} from "./listings.ts";
import { nativeSearch } from "./native-search.ts";

const DEFAULT_LIMIT = 100;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder();

const grepStructuredOutput = obj({
  matches: arr(obj({ path: str(), line: num(), text: str() })),
  truncated: bool(),
  matchLimitReached: opt(num()),
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type Row = {
  readonly line: number;
  readonly text: string;
  readonly match: boolean;
};

function scanRows(lines: readonly string[], expression: RegExp, contextLines: number): Row[] {
  const matchIndexes: number[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line !== undefined && expression.test(line)) matchIndexes.push(index);
  }
  if (matchIndexes.length === 0) return [];
  const types = new Map<number, boolean>();
  for (const matchIndex of matchIndexes) {
    const from = Math.max(0, matchIndex - contextLines);
    const to = Math.min(lines.length - 1, matchIndex + contextLines);
    for (let line = from; line <= to; line++) {
      if (line === matchIndex) {
        types.set(line, true);
      } else if (!types.has(line)) {
        types.set(line, false);
      }
    }
  }
  const rows: Row[] = [];
  for (const [line, match] of [...types.entries()].sort((a, b) => a[0] - b[0])) {
    const text = lines[line];
    if (text !== undefined) rows.push({ line: line + 1, text, match });
  }
  return rows;
}

async function readSearchableLines(
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<{ lines: string[] } | { skipped: "binary" | "oversize" | "unreadable" }> {
  const info = await env.fileInfo(path, context);
  if (!info.ok) return { skipped: "unreadable" };
  if (info.value.size > MAX_FILE_BYTES) return { skipped: "oversize" };
  const binary = await env.readBinaryFile(path, context);
  if (!binary.ok) return { skipped: "unreadable" };
  const probe = binary.value.subarray(0, Math.min(binary.value.length, 8192));
  for (const byte of probe) {
    if (byte === 0) return { skipped: "binary" };
  }
  return { lines: UTF8_DECODER.decode(binary.value).split("\n") };
}

export const grepTool = withToolPromptMeta(
  defineTool({
    name: "grep",
    description:
      "Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to 100 matches or 50KB (whichever is hit first). Long lines are truncated to 500 chars.",
    parameters: obj({
      pattern: str({ description: "Search pattern (regex or literal string)" }),
      path: opt(str({ description: "Directory or file to search (default: current directory)" })),
      glob: opt(
        str({
          description:
            "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
        }),
      ),
      ignoreCase: opt(bool({ description: "Case-insensitive search (default: false)" })),
      literal: opt(
        bool({ description: "Treat pattern as literal string instead of regex (default: false)" }),
      ),
      context: opt(
        int({ minimum: 0, description: "Lines to show before and after each match (default: 0)" }),
      ),
      limit: opt(
        int({ minimum: 1, description: "Maximum number of matches to return (default: 100)" }),
      ),
    }),
    replay: "safe",
    structuredOutputSchema: grepStructuredOutput,
    execute: async (args, api, context) => {
      context.abortSignal?.throwIfAborted();
      const checked = requireEnv(api);
      if (!checked.ok) return checked.result;
      const { env } = checked;

      let expression: RegExp;
      try {
        const source = args.literal === true ? escapeRegExp(args.pattern) : args.pattern;
        expression = new RegExp(source, args.ignoreCase === true ? "i" : "");
      } catch (error) {
        return errorResult(
          `Invalid regular expression: ${(error as Error).message}`,
          "invalid_regex",
        );
      }
      const effectiveLimit = Math.min(
        WALK_MAX_ENTRIES,
        Math.max(1, Math.floor(args.limit ?? DEFAULT_LIMIT)),
      );
      const contextLines = Math.max(0, Math.floor(args.context ?? 0));

      const resolved = await env.absolutePath(args.path ?? ".", context);
      if (!resolved.ok) return errorResult(resolved.error.message, resolved.error.code);
      const info = await env.fileInfo(resolved.value, context);
      if (!info.ok) return errorResult(`Path not found: ${resolved.value}`, info.error.code);

      const targets: { path: string; display: string }[] = [];
      let listingTruncated = false;
      if (info.value.kind === "file") {
        targets.push({ path: resolved.value, display: resolved.value });
      } else if (info.value.kind === "directory") {
        const accepts = args.glob === undefined ? () => true : compileGlob(args.glob);
        const native =
          args.pattern !== "" &&
          !/\r|\n/.test(args.pattern) &&
          (args.literal === true || !/[\\^$?]/.test(args.pattern))
            ? await nativeSearch(
                env,
                resolved.value,
                "rg",
                [
                  "--no-config",
                  "--files-with-matches",
                  "--text",
                  "--null",
                  "--sort",
                  "path",
                  "--hidden",
                  "--no-require-git",
                  "--no-ignore-global",
                  "--glob",
                  "!.git",
                  "--max-filesize",
                  String(MAX_FILE_BYTES),
                  ...(args.literal === true ? ["--fixed-strings"] : []),
                  ...(args.ignoreCase === true ? ["--ignore-case"] : []),
                  "--",
                  args.pattern,
                  ".",
                ],
                accepts,
                WALK_MAX_ENTRIES,
                context,
              )
            : undefined;
        const listing =
          native === undefined
            ? await walkFiles(env, args.path ?? ".", context)
            : {
                ok: true as const,
                truncated: native.truncated,
                entries: native.paths.map((path) => ({ path, kind: "file" as const })),
              };
        if (!listing.ok) return errorResult(listing.error, "walk_error");
        listingTruncated = listing.truncated;
        for (const entry of listing.entries) {
          if (entry.kind !== "file") continue;
          if (!accepts(entry.path)) continue;
          const joined = await env.joinPath([resolved.value, ...entry.path.split("/")], context);
          targets.push({
            path: joined.ok ? joined.value : `${resolved.value}/${entry.path}`,
            display: entry.path,
          });
        }
      } else {
        return errorResult(`Not a file or directory: ${resolved.value}`, "invalid_path");
      }

      const emitted: string[] = [];
      const matchesOut: { path: string; line: number; text: string }[] = [];
      const detailMatches: GrepMatchDetail[] = [];
      let matchCount = 0;
      let limitHit = false;
      let trailingContextEnd = -1;
      let lastFile: string | undefined;
      let matchLimitReached = false;
      let linesTruncated = false;
      let oversizeSkipped = 0;
      let doneScanning = false;

      const pushRow = (display: string, row: Row, asMatch: boolean) => {
        const sanitized = row.text.replace(/\r?\n?$/, "");
        const truncated = truncateLine(sanitized);
        if (truncated.wasTruncated) linesTruncated = true;
        const rendered = asMatch
          ? `${display}:${row.line}: ${truncated.text}`
          : `${display}-${row.line}- ${truncated.text}`;
        emitted.push(rendered);
        if (asMatch) {
          matchesOut.push({ path: display, line: row.line, text: truncated.text });
          detailMatches.push({ file: display, line: row.line, text: truncated.text });
        } else {
          detailMatches.push({
            file: display,
            line: row.line,
            text: truncated.text,
            context: true,
          });
        }
      };

      for (const target of targets) {
        context.abortSignal?.throwIfAborted();
        if (doneScanning) break;
        if (limitHit && matchLimitReached) break;
        const read = await readSearchableLines(env, target.path, context);
        if ("skipped" in read) {
          if (read.skipped === "oversize") oversizeSkipped += 1;
          continue;
        }
        if (limitHit) {
          if (read.lines.some((line) => expression.test(line))) {
            matchLimitReached = true;
            break;
          }
          continue;
        }
        const rows = scanRows(read.lines, expression, contextLines);
        for (const row of rows) {
          const inWindow =
            limitHit && target.display === lastFile && row.line <= trailingContextEnd;
          if (!limitHit) {
            pushRow(target.display, row, row.match);
            if (row.match) {
              matchCount += 1;
              lastFile = target.display;
              if (matchCount >= effectiveLimit) {
                limitHit = true;
                trailingContextEnd = row.line + contextLines;
              }
            }
            continue;
          }
          if (inWindow) {
            pushRow(target.display, row, false);
            continue;
          }
          if (row.match) {
            matchLimitReached = true;
            doneScanning = true;
            break;
          }
        }
      }

      if (matchCount === 0) {
        const diagnostics: ToolDiagnostic[] = [];
        if (oversizeSkipped > 0) {
          diagnostics.push({
            severity: "info",
            code: "oversize_skipped",
            message: `${oversizeSkipped} files over ${formatSize(MAX_FILE_BYTES)} skipped`,
          });
        }
        if (listingTruncated) {
          diagnostics.push({
            severity: "info",
            code: "listing_truncated",
            message: "directory listing truncated before every entry was seen",
          });
        }
        const details: GrepToolDetails = { kind: "grep", matches: [] };
        return {
          output: [{ type: "text" as const, text: "No matches found" }],
          structuredOutput: { matches: [], truncated: false },
          details,
          ...(diagnostics.length > 0 ? { diagnostics } : {}),
        };
      }

      const notices: string[] = [];
      const diagnostics: ToolDiagnostic[] = [];
      if (matchLimitReached) {
        const message = `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`;
        notices.push(message);
        diagnostics.push({ severity: "info", code: "match_limit", message });
      }
      if (linesTruncated) {
        const message = "Some lines truncated to 500 chars. Use read tool to see full lines";
        notices.push(message);
        diagnostics.push({ severity: "info", code: "lines_truncated", message });
      }
      if (oversizeSkipped > 0) {
        const message = `${oversizeSkipped} files over ${formatSize(MAX_FILE_BYTES)} skipped`;
        notices.push(message);
        diagnostics.push({ severity: "info", code: "oversize_skipped", message });
      }
      if (listingTruncated) {
        const message = "directory listing truncated before every entry was seen";
        notices.push(message);
        diagnostics.push({ severity: "info", code: "listing_truncated", message });
      }

      const { text, truncation } = formatTruncatedListing(emitted, notices);
      if (truncation.truncated) {
        diagnostics.push({
          severity: "info",
          code: "truncated",
          message: `${formatSize(DEFAULT_MAX_BYTES)} limit reached`,
        });
      }

      const details: GrepToolDetails = {
        kind: "grep",
        matches: detailMatches,
        ...(truncation.truncated ? { truncated: true } : {}),
        ...(matchLimitReached ? { matchLimitReached: effectiveLimit } : {}),
        ...(linesTruncated ? { linesTruncated: true } : {}),
      };
      return {
        output: [{ type: "text" as const, text }],
        structuredOutput: {
          matches: matchesOut,
          truncated: truncation.truncated,
          ...(matchLimitReached ? { matchLimitReached: effectiveLimit } : {}),
        },
        details,
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
      };
    },
  }),
  {
    promptSnippet: "Search file contents for patterns (respects .gitignore)",
    promptGuidelines: [
      "Use grep to search file contents by regex or literal pattern (with optional glob filter like 'src/**/*.ts') before reading candidate files; it respects .gitignore and truncates at 100 matches or 50KB.",
    ],
  },
);
