import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createIgnoreRule, type IgnoreRule, isIgnoredByRules } from "../../shared/ignore.ts";
import {
  DEFAULT_MAX_BYTES,
  formatSize,
  type TruncationResult,
  truncateHead,
} from "../../shared/truncate.ts";

type WalkEntry = {
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
};

type WalkResult =
  | { ok: true; entries: WalkEntry[]; truncated: boolean }
  | { ok: false; error: string };

export const WALK_MAX_ENTRIES = 50000;

export function errorResult(text: string, code: string): ToolExecutionResult {
  return {
    output: [{ type: "text", text }],
    isError: true,
    diagnostics: [{ severity: "error", code, message: text }],
  };
}

export function requireEnv(
  api: ToolExecutionApi,
):
  | { readonly ok: true; readonly env: ExecutionEnv }
  | { readonly ok: false; readonly result: ToolExecutionResult } {
  if (api.env === undefined) {
    return {
      ok: false,
      result: errorResult(
        "This tool needs a workspace environment, which this conversation does not have.",
        "no_env",
      ),
    };
  }
  return { ok: true, env: api.env };
}

export function formatTruncatedListing(
  lines: readonly string[],
  notices: readonly string[] = [],
): { readonly text: string; readonly truncation: TruncationResult } {
  const truncation = truncateHead(lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
  const allNotices = [...notices];
  if (truncation.truncated) {
    allNotices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
  }
  const text =
    allNotices.length > 0
      ? `${truncation.content}\n\n[${allNotices.join(". ")}]`
      : truncation.content;
  return { text, truncation };
}

async function readGitignore(
  env: ExecutionEnv,
  dir: string,
  base: string,
  context: Context,
): Promise<IgnoreRule | undefined> {
  const joined = await env.joinPath([dir, ".gitignore"], context);
  if (!joined.ok) return undefined;
  const content = await env.readTextFile(joined.value, context);
  if (!content.ok) return undefined;
  return createIgnoreRule(base, content.value);
}

async function resolveWalkRoot(
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<{ ok: true; root: string } | { ok: false; error: string }> {
  const resolved = await env.absolutePath(path === "" ? "." : path, context);
  if (!resolved.ok) return { ok: false, error: resolved.error.message };
  const info = await env.fileInfo(resolved.value, context);
  if (!info.ok) return { ok: false, error: info.error.message };
  if (info.value.kind !== "directory") {
    return { ok: false, error: `Not a directory: ${resolved.value}` };
  }
  return { ok: true, root: resolved.value };
}

async function* iterateWalkEntries(
  env: ExecutionEnv,
  root: string,
  respectGitignore: boolean,
  context: Context,
): AsyncGenerator<WalkEntry> {
  async function* descend(
    dir: string,
    base: string,
    inherited: readonly IgnoreRule[],
  ): AsyncGenerator<WalkEntry> {
    context.abortSignal?.throwIfAborted();
    const listing = await env.listDir(dir, context);
    if (!listing.ok) return;
    let rules = inherited;
    if (respectGitignore && base !== "" && listing.value.some((e) => e.name === ".gitignore")) {
      const rule = await readGitignore(env, dir, base, context);
      if (rule !== undefined) rules = [...inherited, rule];
    }
    for (const entry of [...listing.value].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      context.abortSignal?.throwIfAborted();
      if (entry.name === ".git") continue;
      const relative = base === "" ? entry.name : `${base}/${entry.name}`;
      const isDirectory = entry.kind === "directory";
      if (respectGitignore && isIgnoredByRules(rules, relative, isDirectory)) continue;
      yield { path: relative, kind: entry.kind };
      if (isDirectory) {
        const joined = await env.joinPath([dir, entry.name], context);
        yield* descend(joined.ok ? joined.value : `${dir}/${entry.name}`, relative, rules);
      }
    }
  }

  const rootRules: IgnoreRule[] = [];
  if (respectGitignore) {
    const rootRule = await readGitignore(env, root, "", context);
    if (rootRule !== undefined) rootRules.push(rootRule);
  }
  yield* descend(root, "", rootRules);
}

export async function walkFiles(
  env: ExecutionEnv,
  path: string,
  context: Context,
  options: { maxEntries?: number; respectGitignore?: boolean } = {},
): Promise<WalkResult> {
  const resolved = await resolveWalkRoot(env, path, context);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const maxEntries = options.maxEntries ?? WALK_MAX_ENTRIES;
  const entries: WalkEntry[] = [];
  let truncated = false;
  for await (const entry of iterateWalkEntries(
    env,
    resolved.root,
    options.respectGitignore !== false,
    context,
  )) {
    if (entries.length >= maxEntries) {
      truncated = true;
      break;
    }
    entries.push(entry);
  }
  return { ok: true, entries, truncated };
}

export async function walkMatchingFiles(
  env: ExecutionEnv,
  path: string,
  accepts: (relative: string) => boolean,
  maxMatches: number,
  context: Context,
): Promise<{ ok: true; paths: string[]; truncated: boolean } | { ok: false; error: string }> {
  const resolved = await resolveWalkRoot(env, path, context);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const paths: string[] = [];
  let visited = 0;
  for await (const entry of iterateWalkEntries(env, resolved.root, true, context)) {
    visited++;
    if (entry.kind !== "directory" && accepts(entry.path)) {
      paths.push(entry.path);
      if (paths.length >= maxMatches) return { ok: true, paths, truncated: false };
    }
    if (visited >= WALK_MAX_ENTRIES) return { ok: true, paths, truncated: true };
  }
  return { ok: true, paths, truncated: false };
}

function globRegexSource(pattern: string, start: number, end: number): string {
  let source = "";
  let i = start;
  while (i < end) {
    const char = pattern[i] as string;
    if (char === "*") {
      let next = i + 1;
      while (next < end && pattern[next] === "*") next++;
      const atSegmentStart = i === start || pattern[i - 1] === "/";
      if (next - i >= 2 && atSegmentStart) {
        if (pattern[next] === "/") {
          source += "(?:[^/]+/)*";
          i = next + 1;
          continue;
        }
        if (next >= end) {
          source += ".*";
          i = next;
          continue;
        }
      }
      source += "[^/]*";
      i = next;
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      i++;
      continue;
    }
    if (char === "[") {
      let close = i + 1;
      if (pattern[close] === "!" || pattern[close] === "^") close++;
      if (pattern[close] === "]") close++;
      while (close < end && pattern[close] !== "]") close++;
      if (close < end && close > i + 1) {
        const raw = pattern.slice(i + 1, close);
        const body = raw.startsWith("!") ? `^${raw.slice(1)}` : raw;
        if (body !== "" && body !== "^") {
          source += `[${body.replace(/\\/g, "\\\\")}]`;
          i = close + 1;
          continue;
        }
      }
      source += "\\[";
      i++;
      continue;
    }
    if (char === "{") {
      let close = i + 1;
      let depth = 1;
      while (close < end && depth > 0) {
        const c = pattern[close];
        if (c === "[") {
          const bracketEnd = pattern.indexOf("]", close + 1);
          close = bracketEnd === -1 ? end : bracketEnd;
        } else if (c === "{") depth++;
        else if (c === "}") depth--;
        close++;
      }
      if (depth === 0) {
        const innerEnd = close - 1;
        const branches: string[] = [];
        let branchStart = i + 1;
        let nested = 0;
        for (let k = i + 1; k <= innerEnd; k++) {
          const c = pattern[k];
          if (c === "[") {
            const bracketEnd = pattern.indexOf("]", k + 1);
            if (bracketEnd !== -1 && bracketEnd < innerEnd) k = bracketEnd;
          } else if (c === "{") nested++;
          else if (c === "}") nested--;
          if ((c === "," && nested === 0) || k === innerEnd) {
            branches.push(globRegexSource(pattern, branchStart, k));
            branchStart = k + 1;
          }
        }
        source += `(?:${branches.join("|")})`;
        i = close;
        continue;
      }
      source += "\\{";
      i++;
      continue;
    }
    source += char.replace(/[\\^$.|+()]/g, "\\$&");
    i++;
  }
  return source;
}

export function compileGlob(pattern: string): (path: string) => boolean {
  const cleaned = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const expression = new RegExp(`^${globRegexSource(cleaned, 0, cleaned.length)}$`);
  const normalize = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned.includes("/")) {
    return (path: string) => {
      const normalized = normalize(path);
      const slash = normalized.lastIndexOf("/");
      const basename = slash === -1 ? normalized : normalized.slice(slash + 1);
      return expression.test(basename);
    };
  }
  return (path: string) => expression.test(normalize(path));
}
