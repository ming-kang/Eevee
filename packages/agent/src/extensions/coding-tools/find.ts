import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import { defineTool, type ToolDiagnostic } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { arr, bool, int, num, obj, opt, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "../../context/tool-meta.ts";
import { DEFAULT_MAX_BYTES, formatSize } from "../../shared/truncate.ts";
import {
  compileGlob,
  errorResult,
  formatTruncatedListing,
  requireEnv,
  WALK_MAX_ENTRIES,
  walkMatchingFiles,
} from "./listings.ts";

const DEFAULT_LIMIT = 1000;
const MAX_STDERR_CHARS = 8 * 1024;

const findStructuredOutput = obj({
  paths: arr(str()),
  truncated: bool(),
  resultLimitReached: opt(num()),
});

type FindListing =
  | { readonly ok: true; readonly paths: string[]; readonly listingTruncated: boolean }
  | { readonly ok: false; readonly message: string; readonly code: string };

async function findWithRg(
  env: ExecutionEnv,
  root: string,
  accepts: (relative: string) => boolean,
  effectiveLimit: number,
  context: Context,
): Promise<
  | { ok: true; paths: string[] }
  | { ok: false; spawnMissing: boolean; message: string; stderr: string }
> {
  const stop = new AbortController();
  const signal = context.abortSignal
    ? AbortSignal.any([context.abortSignal, stop.signal])
    : stop.signal;

  const paths: string[] = [];
  let pending = "";
  let stderrTail = "";
  let stoppedEarly = false;

  const pushLine = (raw: string) => {
    if (stoppedEarly) return;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") return;
    const rel = line.replace(/\\/g, "/").replace(/^\.\//, "");
    if (rel === "" || rel === ".git" || rel.startsWith(".git/") || !accepts(rel)) return;
    paths.push(rel);
    if (paths.length > effectiveLimit) {
      stoppedEarly = true;
      stop.abort();
    }
  };

  const result = await env.exec(
    [
      "rg",
      "--files",
      "--hidden",
      "--no-config",
      "--no-require-git",
      "--no-ignore-global",
      "--glob",
      "!.git",
      "--",
      ".",
    ],
    {
      cwd: root,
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
          pushLine(line);
          nl = stoppedEarly ? -1 : pending.indexOf("\n");
        }
      },
    },
    withAbortSignal(signal, context),
  );

  context.abortSignal?.throwIfAborted();
  if (!stoppedEarly && pending !== "") pushLine(pending);

  if (result.ok) {
    if (stoppedEarly || result.value.exitCode === 0 || result.value.exitCode === 1) {
      return { ok: true, paths: paths.slice(0, effectiveLimit + 1) };
    }
    return {
      ok: false,
      spawnMissing: false,
      message: `rg exited with code ${result.value.exitCode}`,
      stderr: stderrTail,
    };
  }
  if (stop.signal.aborted && result.error.code === "aborted") {
    return { ok: true, paths: paths.slice(0, effectiveLimit + 1) };
  }
  return {
    ok: false,
    spawnMissing: result.error.code === "spawn_error",
    message: result.error.message,
    stderr: stderrTail,
  };
}

async function findPaths(
  env: ExecutionEnv,
  root: string,
  pattern: string,
  effectiveLimit: number,
  context: Context,
): Promise<FindListing> {
  const accepts = compileGlob(pattern);

  if (env.listFiles !== undefined) {
    const listed = await env.listFiles(
      root,
      { hidden: true, gitignore: true, exclude: [".git"], maxEntries: WALK_MAX_ENTRIES },
      context,
    );
    context.abortSignal?.throwIfAborted();
    if (listed.ok) {
      const paths: string[] = [];
      for (const entry of listed.value.entries) {
        if (entry.kind === "directory" || !accepts(entry.path)) continue;
        paths.push(entry.path);
        if (paths.length > effectiveLimit) break;
      }
      return {
        ok: true,
        paths: paths.slice(0, effectiveLimit + 1),
        listingTruncated: listed.value.truncated && paths.length <= effectiveLimit,
      };
    }
  }

  const native = await findWithRg(env, root, accepts, effectiveLimit, context);
  if (native.ok) {
    return { ok: true, paths: native.paths, listingTruncated: false };
  }
  if (!native.spawnMissing) {
    const summary = native.stderr.trim().slice(0, 2000);
    return { ok: false, message: `find failed: ${summary || native.message}`, code: "find_failed" };
  }

  const fallback = await walkMatchingFiles(env, root, accepts, effectiveLimit + 1, context);
  if (!fallback.ok) return { ok: false, message: fallback.error, code: "walk_error" };
  return {
    ok: true,
    paths: fallback.paths,
    listingTruncated: fallback.truncated,
  };
}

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
      const resolved = await env.absolutePath(args.path || ".", context);
      if (!resolved.ok) return errorResult(resolved.error.message, resolved.error.code);
      const info = await env.fileInfo(resolved.value, context);
      if (!info.ok) return errorResult(`Path not found: ${resolved.value}`, "walk_error");
      if (info.value.kind !== "directory") {
        return errorResult(`Not a directory: ${resolved.value}`, "walk_error");
      }

      const pattern = args.pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
      const listing = await findPaths(env, resolved.value, pattern, effectiveLimit, context);
      if (!listing.ok) return errorResult(listing.message, listing.code);

      const resultLimitReached = listing.paths.length > effectiveLimit;
      const matched = listing.paths.slice(0, effectiveLimit);
      const listingTruncated =
        listing.listingTruncated && matched.length <= effectiveLimit && !resultLimitReached;

      if (matched.length === 0) {
        return {
          output: [{ type: "text" as const, text: "No files found matching pattern" }],
          structuredOutput: { paths: [], truncated: false },
          ...(listingTruncated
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
      if (listingTruncated) {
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
