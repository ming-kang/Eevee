import { type Context, withAbortSignal } from "@earendil-works/chord/context";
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

const DEFAULT_LIMIT = 100;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_CHARS = 16 * 1024;

const grepStructuredOutput = obj({
  matches: arr(obj({ path: str(), line: num(), text: str() })),
  truncated: bool(),
  matchLimitReached: opt(num()),
});

type GrepArgs = {
  readonly pattern: string;
  readonly path?: string;
  readonly glob?: string;
  readonly ignoreCase?: boolean;
  readonly literal?: boolean;
  readonly context?: number;
  readonly limit?: number;
};

type ScanOutput = {
  readonly emitted: string[];
  readonly matchesOut: { path: string; line: number; text: string }[];
  readonly detailMatches: GrepMatchDetail[];
  readonly matchCount: number;
  readonly matchLimitReached: boolean;
  readonly linesTruncated: boolean;
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeField(field: unknown): string {
  if (typeof field !== "object" || field === null) return "";
  const record = field as { text?: unknown; bytes?: unknown };
  if (typeof record.text === "string") return record.text;
  if (typeof record.bytes === "string") return Buffer.from(record.bytes, "base64").toString("utf8");
  return "";
}

function normalizeRelativePath(raw: string): string {
  const unified = raw.replace(/\\/g, "/");
  return unified.startsWith("./") ? unified.slice(2) : unified;
}

function rgFlags(args: GrepArgs, contextLines: number): string[] {
  return [
    "--no-config",
    "--json",
    "--hidden",
    "--no-require-git",
    "--no-ignore-global",
    "--sort",
    "path",
    "--glob",
    "!.git",
    "--max-filesize",
    String(MAX_FILE_BYTES),
    ...(args.literal === true ? ["--fixed-strings"] : []),
    ...(args.ignoreCase === true ? ["--ignore-case"] : []),
    ...(contextLines > 0 ? ["--context", String(contextLines)] : []),
  ];
}

async function grepWithRg(
  env: ExecutionEnv,
  args: GrepArgs,
  resolvedPath: string,
  isFile: boolean,
  effectiveLimit: number,
  contextLines: number,
  context: Context,
): Promise<
  | { ok: true; scan: ScanOutput }
  | { ok: false; spawnMissing: boolean; message: string; stderr: string; exitCode?: number }
> {
  const stop = new AbortController();
  const signal = context.abortSignal
    ? AbortSignal.any([context.abortSignal, stop.signal])
    : stop.signal;

  const emitted: string[] = [];
  const matchesOut: { path: string; line: number; text: string }[] = [];
  const detailMatches: GrepMatchDetail[] = [];
  let matchCount = 0;
  let limitHit = false;
  let matchLimitReached = false;
  let linesTruncated = false;
  let trailingContextEnd = -1;
  let lastMatchFile = "";
  let stoppedEarly = false;
  let pending = "";
  let stderrTail = "";
  const accepts = args.glob === undefined ? undefined : compileGlob(args.glob);

  const pushRow = (display: string, line: number, rawText: string, isMatch: boolean) => {
    const truncated = truncateLine(rawText.replace(/\r?\n$/, ""));
    if (truncated.wasTruncated) linesTruncated = true;
    emitted.push(
      isMatch ? `${display}:${line}: ${truncated.text}` : `${display}-${line}- ${truncated.text}`,
    );
    detailMatches.push({
      file: display,
      line,
      text: truncated.text,
      ...(isMatch ? {} : { context: true }),
    });
    if (isMatch) {
      matchesOut.push({ path: display, line, text: truncated.text });
      matchCount += 1;
    }
  };

  const parseLine = (raw: string) => {
    if (stoppedEarly || raw.trim() === "") return;
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof event !== "object" || event === null) return;
    const record = event as { type?: unknown; data?: unknown };
    if (
      (record.type !== "match" && record.type !== "context") ||
      typeof record.data !== "object" ||
      record.data === null
    ) {
      return;
    }
    const data = record.data as { path?: unknown; lines?: unknown; line_number?: unknown };
    if (typeof data.line_number !== "number") return;
    const isMatch = record.type === "match";
    const display = isFile ? resolvedPath : normalizeRelativePath(decodeField(data.path));
    if (!isFile && accepts !== undefined && !accepts(display)) return;
    if (!isMatch) {
      if (!limitHit || (display === lastMatchFile && data.line_number <= trailingContextEnd)) {
        pushRow(display, data.line_number, decodeField(data.lines), false);
      }
      return;
    }
    if (limitHit) {
      matchLimitReached = true;
      stoppedEarly = true;
      stop.abort();
      return;
    }
    pushRow(display, data.line_number, decodeField(data.lines), true);
    if (matchCount >= effectiveLimit) {
      limitHit = true;
      lastMatchFile = display;
      trailingContextEnd = data.line_number + contextLines;
    }
  };

  const result = await env.exec(
    ["rg", ...rgFlags(args, contextLines), "--", args.pattern, isFile ? resolvedPath : "."],
    {
      ...(isFile ? {} : { cwd: resolvedPath }),
      onOutput: (text, _ctx, info) => {
        if (info.stream === "stderr") {
          stderrTail = (stderrTail + text).slice(-MAX_STDERR_CHARS);
          return;
        }
        if (stoppedEarly) return;
        pending += text;
        let nl = pending.indexOf("\n");
        while (nl !== -1 && !stoppedEarly) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          parseLine(line.endsWith("\r") ? line.slice(0, -1) : line);
          nl = stoppedEarly ? -1 : pending.indexOf("\n");
        }
      },
    },
    withAbortSignal(signal, context),
  );

  context.abortSignal?.throwIfAborted();
  if (!stoppedEarly && pending.trim() !== "") parseLine(pending);
  const scan: ScanOutput = {
    emitted,
    matchesOut,
    detailMatches,
    matchCount,
    matchLimitReached,
    linesTruncated,
  };
  if (result.ok) {
    const exitCode = result.value.exitCode;
    if (exitCode === 0 || (exitCode === 1 && !stoppedEarly)) return { ok: true, scan };
    return {
      ok: false,
      spawnMissing: false,
      message: `rg exited with code ${exitCode}`,
      stderr: stderrTail,
      exitCode,
    };
  }
  if (stop.signal.aborted && result.error.code === "aborted") return { ok: true, scan };
  return {
    ok: false,
    spawnMissing: result.error.code === "spawn_error",
    message: result.error.message,
    stderr: stderrTail,
  };
}

async function grepFallback(
  env: ExecutionEnv,
  args: GrepArgs,
  expression: RegExp,
  resolvedPath: string,
  isFile: boolean,
  effectiveLimit: number,
  contextLines: number,
  context: Context,
): Promise<ScanOutput> {
  const emitted: string[] = [];
  const matchesOut: { path: string; line: number; text: string }[] = [];
  const detailMatches: GrepMatchDetail[] = [];
  let matchCount = 0;
  let matchLimitReached = false;
  let linesTruncated = false;
  let done = false;

  const pushRow = (display: string, line: number, text: string, isMatch: boolean) => {
    const truncated = truncateLine(text.replace(/\r$/, ""));
    if (truncated.wasTruncated) linesTruncated = true;
    emitted.push(
      isMatch ? `${display}:${line}: ${truncated.text}` : `${display}-${line}- ${truncated.text}`,
    );
    detailMatches.push({
      file: display,
      line,
      text: truncated.text,
      ...(isMatch ? {} : { context: true }),
    });
    if (isMatch) {
      matchesOut.push({ path: display, line, text: truncated.text });
      matchCount += 1;
    }
  };

  const targets: { path: string; display: string }[] = [];
  if (isFile) {
    targets.push({ path: resolvedPath, display: resolvedPath });
  } else {
    const listed = await walkFiles(env, args.path ?? ".", context);
    if (listed.ok) {
      const accepts = args.glob === undefined ? undefined : compileGlob(args.glob);
      for (const entry of listed.entries) {
        if (entry.kind !== "file" || (accepts !== undefined && !accepts(entry.path))) continue;
        targets.push({ path: `${resolvedPath}/${entry.path}`, display: entry.path });
      }
    }
  }

  for (const target of targets) {
    if (done) break;
    context.abortSignal?.throwIfAborted();
    const info = await env.fileInfo(target.path, context);
    if (!info.ok || info.value.size > MAX_FILE_BYTES) continue;
    const reader = await env.openTextLineReader(target.path, context);
    if (!reader.ok) continue;
    const history: { line: number; text: string }[] = [];
    let lastEmitted = 0;
    let trailing = 0;
    let lineNumber = 0;
    try {
      for (;;) {
        const next = await reader.value.readLine(context);
        if (!next.ok || next.value === undefined) break;
        lineNumber += 1;
        const text = next.value.text;
        if (lineNumber === 1 && text.includes("\0")) break;
        expression.lastIndex = 0;
        if (expression.test(text)) {
          if (matchCount >= effectiveLimit) {
            matchLimitReached = true;
            done = true;
            break;
          }
          for (const item of history) {
            if (item.line > lastEmitted) pushRow(target.display, item.line, item.text, false);
          }
          pushRow(target.display, lineNumber, text, true);
          lastEmitted = lineNumber;
          trailing = contextLines;
          history.length = 0;
        } else if (trailing > 0 && lineNumber > lastEmitted) {
          pushRow(target.display, lineNumber, text, false);
          lastEmitted = lineNumber;
          trailing -= 1;
        } else if (contextLines > 0) {
          history.push({ line: lineNumber, text });
          if (history.length > contextLines) history.shift();
        }
      }
    } finally {
      await reader.value.close(context);
    }
  }
  return { emitted, matchesOut, detailMatches, matchCount, matchLimitReached, linesTruncated };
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

      const expression = (() => {
        try {
          const source = args.literal === true ? escapeRegExp(args.pattern) : args.pattern;
          return new RegExp(source, args.ignoreCase === true ? "i" : "");
        } catch {
          return undefined;
        }
      })();
      if (expression === undefined) {
        return errorResult(`Invalid regular expression: ${args.pattern}`, "invalid_regex");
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
      if (info.value.kind !== "file" && info.value.kind !== "directory") {
        return errorResult(`Not a file or directory: ${resolved.value}`, "invalid_path");
      }

      const native = await grepWithRg(
        env,
        args,
        resolved.value,
        info.value.kind === "file",
        effectiveLimit,
        contextLines,
        context,
      );
      let scan: ScanOutput;
      if (native.ok) {
        scan = native.scan;
      } else if (native.spawnMissing) {
        scan = await grepFallback(
          env,
          args,
          expression,
          resolved.value,
          info.value.kind === "file",
          effectiveLimit,
          contextLines,
          context,
        );
      } else if (/regex parse error|error parsing regex/i.test(native.stderr)) {
        const detail = native.stderr.trim().split("\n").slice(0, 6).join("\n");
        return errorResult(
          `Invalid regular expression: ${detail || native.message}`,
          "invalid_regex",
        );
      } else {
        const summary = native.stderr.trim().slice(0, 2000);
        return errorResult(`grep failed: ${summary || native.message}`, "grep_failed");
      }

      const { emitted, matchesOut, detailMatches, matchCount, matchLimitReached, linesTruncated } =
        scan;
      if (matchCount === 0) {
        const details: GrepToolDetails = { kind: "grep", matches: [] };
        return {
          output: [{ type: "text" as const, text: "No matches found" }],
          structuredOutput: { matches: [], truncated: false },
          details,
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
