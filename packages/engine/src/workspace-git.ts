import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type {
  GitFileStatusCode,
  ProjectGitStatusResponse,
  WorkspaceGitDiffResponse,
  WorkspaceGitEntry,
  WorkspaceGitStatus,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { PROCESS_TREE_SPAWN_OPTIONS, terminateProcessTree } from "./process-tree.ts";
import {
  fileNotFound,
  isContainedIn,
  outsideWorkspace,
  resolveInsideWorkspace,
} from "./workspace-files.ts";

const GIT_TIMEOUT_MS = 5_000;
const GIT_PIPE_RELEASE_MS = 2_000;
const GIT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const GIT_MAX_STDERR_CHARS = 64 * 1024;
const MAX_DIFF_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8_192;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const inflightWorkspaceStatus = new Map<string, Promise<WorkspaceGitStatus>>();
const binaryEnv: ExecutionEnv = new NodeExecutionEnv({ cwd: process.cwd() });

type GitProcessResult = {
  readonly ok: boolean;
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly overflowed: boolean;
  readonly timedOut: boolean;
};

type GitExecResult = {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly limited: boolean;
};

type TextBlobResult =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "binary" }
  | { readonly kind: "too-large" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" };

function spawnGit(
  cwd: string,
  args: readonly string[],
  maxStdoutBytes: number,
): Promise<GitProcessResult> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", args, {
      ...PROCESS_TREE_SPAWN_OPTIONS,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let overflowed = false;
    let timedOut = false;
    let failed = false;
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      // Git for Windows puts a launcher on PATH; the real git.exe outlives it.
      void terminateProcessTree(child).then(() => {
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, GIT_PIPE_RELEASE_MS).unref();
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, GIT_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      const room = maxStdoutBytes - stdoutBytes;
      stdout.push(chunk.subarray(0, room));
      stdoutBytes += Math.min(chunk.length, room);
      if (chunk.length > room) {
        overflowed = true;
        stop();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < GIT_MAX_STDERR_CHARS) stderr += chunk;
    });
    child.on("error", () => {
      failed = true;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        ok: code === 0 && !failed && !overflowed && !timedOut,
        stdout: Buffer.concat(stdout),
        stderr,
        overflowed,
        timedOut,
      });
    });
  });
}

async function runGit(cwd: string, args: readonly string[]): Promise<GitExecResult> {
  const result = await spawnGit(cwd, ["--literal-pathspecs", ...args], GIT_MAX_STDOUT_BYTES);
  return {
    ok: result.ok,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr,
    limited: result.overflowed || result.timedOut,
  };
}

function decodeUtf8OrBinary(
  data: Buffer,
  incomplete = false,
): { readonly kind: "text"; readonly text: string } | { readonly kind: "binary" } {
  const sniffEnd = Math.min(data.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < sniffEnd; i += 1) {
    if (data[i] === 0) {
      return { kind: "binary" };
    }
  }
  try {
    const text = incomplete
      ? new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: true })
      : UTF8_FATAL_DECODER.decode(data);
    return { kind: "text", text };
  } catch {
    return { kind: "binary" };
  }
}

async function readGitHeadBlob(cwd: string, repoRelPath: string): Promise<TextBlobResult> {
  const result = await spawnGit(cwd, ["show", `HEAD:${repoRelPath}`], MAX_DIFF_BYTES);
  if (result.overflowed) return { kind: "too-large" };
  return result.ok ? decodeUtf8OrBinary(result.stdout) : { kind: "failed" };
}

async function readWorkspaceBlob(realPath: string): Promise<TextBlobResult> {
  const opened = await binaryEnv.openBinaryReader(realPath, { noFollow: true }, BACKGROUND_CONTEXT);
  if (!opened.ok) return { kind: "missing" };
  const reader = opened.value;
  try {
    const info = await reader.info(BACKGROUND_CONTEXT);
    if (!info.ok) return { kind: "missing" };
    const size = info.value.size;
    if (size > MAX_DIFF_BYTES) {
      const sniff = await reader.read(0, Math.min(size, BINARY_SNIFF_BYTES), BACKGROUND_CONTEXT);
      if (!sniff.ok) return { kind: "missing" };
      for (const byte of sniff.value) {
        if (byte === 0) return { kind: "binary" };
      }
      return { kind: "too-large" };
    }
    const read = await reader.read(0, size, BACKGROUND_CONTEXT);
    if (!read.ok) return { kind: "missing" };
    return decodeUtf8OrBinary(Buffer.from(read.value));
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

function mapPorcelainCode(x: string, y: string): GitFileStatusCode | undefined {
  const xy = `${x}${y}`;
  if (xy === "??") return "U";
  if (xy === "!!" || xy === "  ") return undefined;
  if (x === "R" || y === "R") return "R";
  if (x === "D" || y === "D") return "D";
  if (x === "A" || y === "A" || x === "C" || y === "C") return "A";
  return "M";
}

export function parseGitStatusPorcelain(output: string, prefix = ""): WorkspaceGitEntry[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const entries: WorkspaceGitEntry[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i];
    if (!record || record.length < 4 || record[2] !== " ") continue;
    const x = record[0] ?? " ";
    const y = record[1] ?? " ";
    const rawPath = record.slice(3);
    let rawOrigPath: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      rawOrigPath = tokens[i + 1];
      i += 1;
    }
    const status = mapPorcelainCode(x, y);
    if (!status) continue;
    if (!rawPath.startsWith(prefix)) continue;
    const relPath = rawPath.slice(prefix.length);
    if (!relPath || relPath.endsWith("/") || seen.has(relPath)) continue;
    seen.add(relPath);
    let prevRelPath: string | undefined;
    if (rawOrigPath) {
      const strippedOrig = rawOrigPath.startsWith(prefix)
        ? rawOrigPath.slice(prefix.length)
        : undefined;
      if (strippedOrig && !strippedOrig.endsWith("/") && strippedOrig !== relPath) {
        prevRelPath = strippedOrig;
      }
    }
    entries.push({ relPath, ...(prevRelPath ? { prevRelPath } : {}), status });
  }

  return entries;
}

export function parseGitNumstat(output: string, prefix = "") {
  const counts = new Map<string, { additions: number; deletions: number }>();
  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const [, added, removed, path] = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(tokens[i] ?? "") ?? [];
    if (path === undefined) continue;
    const current = path === "" ? tokens[i + 2] : path;
    if (path === "") i += 2;
    if (added === "-" || !current?.startsWith(prefix)) continue;
    counts.set(current.slice(prefix.length), {
      additions: Number(added),
      deletions: Number(removed),
    });
  }
  return counts;
}

async function resolveWorkspaceGitTarget(
  root: string,
  relPath: string,
): Promise<{ readonly realPath?: string; readonly posixRelPath: string }> {
  if (
    relPath.length === 0 ||
    relPath.includes("\0") ||
    isAbsolute(relPath) ||
    (sep === "\\" ? relPath.split(/[/\\]/) : relPath.split("/")).includes("..")
  ) {
    throw outsideWorkspace(`Invalid workspace file path: ${relPath}`, relPath);
  }
  const resolvedRoot = resolve(root);
  const candidate = resolve(resolvedRoot, relPath);
  if (!isContainedIn(resolvedRoot, candidate)) {
    throw outsideWorkspace(`Path escapes workspace: ${relPath}`, relPath);
  }
  const posixRelPath = relative(resolvedRoot, candidate).split(sep).join("/");
  if (!posixRelPath) {
    throw outsideWorkspace(`Invalid workspace file path: ${relPath}`, relPath);
  }

  try {
    const realPath = await resolveInsideWorkspace(root, relPath);
    return { realPath, posixRelPath };
  } catch (error) {
    if (!(error instanceof EngineError) || error.code !== "file_not_found") {
      throw error;
    }
    const realRoot = await realpath(resolvedRoot).catch(() => {
      throw new EngineError("workspace_unreadable", `Workspace path is unreadable: ${root}`, {
        params: { path: root },
      });
    });
    let ancestor = dirname(candidate);
    while (true) {
      try {
        const realAncestor = await realpath(ancestor);
        if (!isContainedIn(realRoot, realAncestor)) {
          throw outsideWorkspace(`Symlink escapes workspace: ${relPath}`, relPath);
        }
        break;
      } catch (ancestorError) {
        if (ancestorError instanceof EngineError) throw ancestorError;
        const parent = dirname(ancestor);
        if (parent === ancestor || !isContainedIn(resolvedRoot, parent)) {
          throw outsideWorkspace(`Invalid workspace file path: ${relPath}`, relPath);
        }
        ancestor = parent;
      }
    }
    return { posixRelPath };
  }
}

async function detectGitRepo(cwd: string): Promise<{ isGitRepo: boolean; prefix: string }> {
  const res = await runGit(cwd, ["rev-parse", "--is-inside-work-tree", "--show-prefix"]);
  if (!res.ok) {
    return { isGitRepo: false, prefix: "" };
  }
  const match = /^true\r?\n([\s\S]*?)\r?\n$/.exec(res.stdout);
  if (!match) {
    return { isGitRepo: false, prefix: "" };
  }
  return { isGitRepo: true, prefix: match[1] ?? "" };
}

async function findGitStatusEntry(cwd: string, prefix: string, relPath: string) {
  const args = ["status", "--porcelain=v1", "-z"];
  const scoped = await runGit(cwd, [...args, "-uall", "--", relPath]);
  const entry = parseGitStatusPorcelain(scoped.stdout, prefix).find(
    (item) => item.relPath === relPath,
  );
  // Git reports a staged rename as an add or delete when the pathspec covers one side.
  if (entry?.status === "R" || /(?:^|\0)[AD]. /.test(scoped.stdout)) {
    const tracked = await runGit(cwd, [...args, "-uno", "--", "."]);
    if (tracked.ok) {
      return (
        parseGitStatusPorcelain(tracked.stdout, prefix).find((item) => item.relPath === relPath) ??
        entry
      );
    }
  }
  return entry;
}

function getSingleWorkspaceGitStatus(workspace: number, root: string): Promise<WorkspaceGitStatus> {
  const resolvedRoot = resolve(root);
  const key = `${workspace}\0${resolvedRoot}`;
  const pending = inflightWorkspaceStatus.get(key);
  if (pending !== undefined) return pending;
  const run = (async (): Promise<WorkspaceGitStatus> => {
    const [repo, statusRes, countRes] = await Promise.all([
      detectGitRepo(resolvedRoot),
      runGit(resolvedRoot, ["status", "--porcelain=v1", "-z", "-uall", "--", "."]),
      runGit(resolvedRoot, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "-M",
        "--numstat",
        "-z",
        "HEAD",
        "--",
        ".",
      ]),
    ]);
    if (!repo.isGitRepo || !statusRes.ok) {
      return { workspace, isGitRepo: false, entries: [] };
    }
    const counts = countRes.ok ? parseGitNumstat(countRes.stdout, repo.prefix) : undefined;
    return {
      workspace,
      isGitRepo: true,
      entries: parseGitStatusPorcelain(statusRes.stdout, repo.prefix).map((entry) => ({
        ...entry,
        ...counts?.get(entry.relPath),
      })),
    };
  })();
  inflightWorkspaceStatus.set(key, run);
  void run.finally(() => {
    if (inflightWorkspaceStatus.get(key) === run) inflightWorkspaceStatus.delete(key);
  });
  return run;
}

export async function getProjectGitStatus(
  workspaces: readonly string[],
): Promise<ProjectGitStatusResponse> {
  const results = await Promise.all(
    workspaces.map((root, workspace) => getSingleWorkspaceGitStatus(workspace, root)),
  );
  return { workspaces: results };
}

function truncateDiff(text: string): { diff: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_DIFF_BYTES) {
    return { diff: text, truncated: false };
  }
  const buf = Buffer.from(text, "utf8");
  let slice = buf.subarray(0, MAX_DIFF_BYTES).toString("utf8");
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > 0) {
    slice = slice.slice(0, lastNewline + 1);
  }
  return { diff: slice, truncated: true };
}

export function synthesizeUntrackedDiff(
  relPath: string,
  content: string,
): { diff: string; truncated: boolean } {
  const lines = content.length === 0 ? [] : content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines.at(-1) === "") {
    lines.pop();
  }
  const header =
    lines.length > 0
      ? `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n`
      : `--- /dev/null\n+++ b/${relPath}\n`;
  const body = lines.map((line) => `+${line}\n`).join("");
  return truncateDiff(header + body);
}

function isBinaryDiffOutput(diff: string): boolean {
  return /^(?:Binary files .+ differ|GIT binary patch)$/m.test(diff);
}

async function readUntrackedFileDiff(
  realPath: string,
  relPath: string,
): Promise<{
  diff: string;
  oldContent?: null;
  newContent?: string;
  binary: boolean;
  truncated: boolean;
}> {
  const opened = await binaryEnv.openBinaryReader(realPath, { noFollow: true }, BACKGROUND_CONTEXT);
  if (!opened.ok) {
    if (opened.error.code === "is_directory" || opened.error.code === "invalid") {
      return { diff: "", binary: false, truncated: false };
    }
    throw fileNotFound(relPath);
  }
  const reader = opened.value;
  try {
    const info = await reader.info(BACKGROUND_CONTEXT);
    if (!info.ok) throw fileNotFound(relPath);
    const size = info.value.size;
    const read = await reader.read(0, Math.min(size, MAX_DIFF_BYTES + 1), BACKGROUND_CONTEXT);
    if (!read.ok) throw fileNotFound(relPath);
    const overshot = size > MAX_DIFF_BYTES;
    const data = Buffer.from(read.value).subarray(0, MAX_DIFF_BYTES);
    const decoded = decodeUtf8OrBinary(data, overshot);
    if (decoded.kind === "binary") {
      return { diff: "", binary: true, truncated: false };
    }
    if (overshot) {
      return {
        diff: synthesizeUntrackedDiff(relPath, decoded.text).diff,
        binary: false,
        truncated: true,
      };
    }
    return {
      diff: decoded.text === "" ? synthesizeUntrackedDiff(relPath, "").diff : "",
      oldContent: null,
      newContent: decoded.text,
      binary: false,
      truncated: false,
    };
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}

const MAX_HEAD_FILE_BYTES = 16 * 1024 * 1024;

export async function readCommittedFile(root: string, relPath: string): Promise<Buffer> {
  const { posixRelPath } = await resolveWorkspaceGitTarget(root, relPath);
  const resolvedRoot = resolve(root);
  const { isGitRepo, prefix } = await detectGitRepo(resolvedRoot);
  if (!isGitRepo) throw fileNotFound(relPath);
  const result = await spawnGit(
    resolvedRoot,
    ["cat-file", "blob", `HEAD:${prefix}${posixRelPath}`],
    MAX_HEAD_FILE_BYTES,
  );
  if (!result.ok) throw fileNotFound(relPath);
  return result.stdout;
}

export async function getWorkspaceGitDiff(
  workspaces: readonly string[],
  workspaceParam: string | null,
  relPathParam: string | null,
): Promise<WorkspaceGitDiffResponse> {
  if (workspaceParam === null || !/^\d+$/.test(workspaceParam) || relPathParam === null) {
    throw new EngineError("invalid_request", "workspace index and relPath are required");
  }
  const workspace = Number(workspaceParam);
  const root = workspaces[workspace];
  if (root === undefined) {
    throw new EngineError("workspace_not_found", "Unknown workspace index");
  }

  const resolvedRoot = resolve(root);
  const { realPath, posixRelPath } = await resolveWorkspaceGitTarget(resolvedRoot, relPathParam);
  const { isGitRepo, prefix } = await detectGitRepo(resolvedRoot);
  if (!isGitRepo) {
    return { workspace, relPath: posixRelPath, diff: "", binary: false, truncated: false };
  }
  const entry = await findGitStatusEntry(resolvedRoot, prefix, posixRelPath);
  const status = entry?.status;
  const prevRelPath = entry?.prevRelPath;
  const meta = {
    ...(prevRelPath ? { prevRelPath } : {}),
    ...(status ? { status } : {}),
  };

  if (status === "U" && realPath) {
    const result = await readUntrackedFileDiff(realPath, posixRelPath);
    return { workspace, relPath: posixRelPath, ...meta, ...result };
  }

  const headRepoPath = `${prefix}${prevRelPath ?? posixRelPath}`;
  const diffTargets = prevRelPath ? [prevRelPath, posixRelPath] : [posixRelPath];

  let [oldBlob, newBlob] = await Promise.all([
    readGitHeadBlob(resolvedRoot, headRepoPath),
    realPath ? readWorkspaceBlob(realPath) : Promise.resolve<TextBlobResult>({ kind: "missing" }),
  ]);

  const runDiff = (...args: string[]) =>
    runGit(resolvedRoot, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
      ...args,
      "--",
      ...diffTargets,
    ]);
  if (
    oldBlob.kind === "text" &&
    newBlob.kind === "text" &&
    oldBlob.text.includes("\r\n") !== newBlob.text.includes("\r\n")
  ) {
    const [counted, ignoring] = await Promise.all([
      runDiff("--numstat", "HEAD"),
      runDiff("--numstat", "--ignore-cr-at-eol", "HEAD"),
    ]);
    if (counted.ok && ignoring.ok && counted.stdout === ignoring.stdout) {
      oldBlob = { kind: "text", text: oldBlob.text.replaceAll("\r\n", "\n") };
      newBlob = { kind: "text", text: newBlob.text.replaceAll("\r\n", "\n") };
    }
  }
  const newAbsent = newBlob.kind === "missing" && !realPath && status === "D";
  if (
    oldBlob.kind === "text" &&
    ((newBlob.kind === "text" && newBlob.text !== oldBlob.text) ||
      (newAbsent && oldBlob.text !== ""))
  ) {
    const stat = await runDiff("--numstat", "HEAD");
    if (stat.ok) {
      if (/^-\t-\t/m.test(stat.stdout)) {
        return {
          workspace,
          relPath: posixRelPath,
          ...meta,
          diff: "",
          binary: true,
          truncated: false,
        };
      }
      if (/^(?:[1-9]\d*\t\d+|\d+\t[1-9]\d*)\t/m.test(stat.stdout)) {
        return {
          workspace,
          relPath: posixRelPath,
          ...meta,
          diff: "",
          oldContent: oldBlob.text,
          newContent: newBlob.kind === "text" ? newBlob.text : null,
          binary: false,
          truncated: false,
        };
      }
    }
  }

  let diffRes = await runDiff("HEAD");
  if (
    !diffRes.ok &&
    /unknown revision|ambiguous argument 'HEAD'|bad revision/i.test(diffRes.stderr)
  ) {
    const cached = await runDiff("--cached");
    diffRes = cached.limited || (cached.ok && cached.stdout.length > 0) ? cached : await runDiff();
  }

  const oldAbsent =
    oldBlob.kind === "failed" && status === "A" && /^new file mode /m.test(diffRes.stdout);
  const unavailable =
    (oldBlob.kind !== "text" && oldBlob.kind !== "binary" && !oldAbsent) ||
    (newBlob.kind !== "text" && newBlob.kind !== "binary" && !newAbsent);

  if (
    oldBlob.kind === "binary" ||
    newBlob.kind === "binary" ||
    (diffRes.ok && isBinaryDiffOutput(diffRes.stdout))
  ) {
    return {
      workspace,
      relPath: posixRelPath,
      ...meta,
      diff: "",
      binary: true,
      truncated: unavailable || diffRes.limited === true,
    };
  }

  const oldContent = oldBlob.kind === "text" ? oldBlob.text : null;
  const newContent = newBlob.kind === "text" ? newBlob.text : null;
  const hasFullContentDiff =
    !unavailable && (oldContent !== newContent || prevRelPath !== undefined);
  const hasHunks = /^@@ /m.test(diffRes.stdout);
  const capped =
    hasFullContentDiff && hasHunks
      ? { diff: "", truncated: false }
      : truncateDiff(diffRes.ok || diffRes.limited ? diffRes.stdout : "");
  return {
    workspace,
    relPath: posixRelPath,
    ...meta,
    diff: capped.diff,
    ...(hasFullContentDiff ? { oldContent, newContent } : {}),
    binary: false,
    truncated: unavailable || !diffRes.ok || capped.truncated,
  };
}
