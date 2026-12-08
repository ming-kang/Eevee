import { execFile } from "node:child_process";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { errorCode } from "@eevee/agent";
import type {
  GitFileStatusCode,
  ProjectGitStatusResponse,
  WorkspaceGitDiffResponse,
  WorkspaceGitEntry,
  WorkspaceGitStatus,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { resolveInsideWorkspace } from "./workspace-files.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_DIFF_BYTES = 512 * 1024;
const MAX_HEAD_BLOB_BUFFER = MAX_DIFF_BYTES + 16 * 1024;
const BINARY_SNIFF_BYTES = 8_192;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const inflightWorkspaceStatus = new Map<string, Promise<WorkspaceGitStatus>>();

type GitExecResult = {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly notFound: boolean;
};

type TextBlobResult =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "binary" }
  | { readonly kind: "too-large" }
  | { readonly kind: "missing" };

async function runGit(cwd: string, args: readonly string[]): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return { ok: true, stdout, stderr, notFound: false };
  } catch (error) {
    const code = errorCode(error);
    const stdout =
      typeof error === "object" &&
      error !== null &&
      "stdout" in error &&
      typeof error.stdout === "string"
        ? error.stdout
        : "";
    const stderr =
      typeof error === "object" &&
      error !== null &&
      "stderr" in error &&
      typeof error.stderr === "string"
        ? error.stderr
        : "";
    return { ok: false, stdout, stderr, notFound: code === "ENOENT" };
  }
}

function decodeUtf8OrBinary(
  data: Buffer,
): { readonly kind: "text"; readonly text: string } | { readonly kind: "binary" } {
  const sniffEnd = Math.min(data.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < sniffEnd; i += 1) {
    if (data[i] === 0) {
      return { kind: "binary" };
    }
  }
  try {
    return { kind: "text", text: UTF8_FATAL_DECODER.decode(data) };
  } catch {
    return { kind: "binary" };
  }
}

async function readGitHeadBlob(cwd: string, repoRelPath: string): Promise<TextBlobResult> {
  try {
    const { stdout } = await execFileAsync("git", ["show", `HEAD:${repoRelPath}`], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_HEAD_BLOB_BUFFER,
      windowsHide: true,
      encoding: "buffer",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    if (stdout.length > MAX_DIFF_BYTES) {
      return { kind: "too-large" };
    }
    return decodeUtf8OrBinary(stdout);
  } catch (error) {
    if (errorCode(error) === "ERR_CHILD_PROCESS_STDOUT_MAXBUFFER") {
      return { kind: "too-large" };
    }
    return { kind: "missing" };
  }
}

async function readWorkspaceBlob(realPath: string): Promise<TextBlobResult> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(realPath, "r");
  } catch {
    return { kind: "missing" };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return { kind: "missing" };
    }
    if (info.size > MAX_DIFF_BYTES) {
      const sniffSize = Math.min(info.size, BINARY_SNIFF_BYTES);
      const sniffBuf = Buffer.alloc(sniffSize);
      const { bytesRead } = await handle.read(sniffBuf, 0, sniffSize, 0);
      for (let i = 0; i < bytesRead; i += 1) {
        if (sniffBuf[i] === 0) return { kind: "binary" };
      }
      return { kind: "too-large" };
    }
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return decodeUtf8OrBinary(buffer.subarray(0, offset));
  } finally {
    await handle.close();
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
  const normalizedPrefix = prefix.replaceAll("\\", "/").replace(/^\/+/, "");
  const tokens = output.split("\0");
  const entries: WorkspaceGitEntry[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i];
    if (!record || record.length < 4 || record[2] !== " ") continue;
    const x = record[0] ?? " ";
    const y = record[1] ?? " ";
    const rawPath = record.slice(3).replaceAll("\\", "/");
    let rawOrigPath: string | undefined;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      rawOrigPath = tokens[i + 1]?.replaceAll("\\", "/");
      i += 1;
    }
    const status = mapPorcelainCode(x, y);
    if (!status) continue;
    if (normalizedPrefix && !rawPath.startsWith(normalizedPrefix)) continue;
    const relPath = normalizedPrefix ? rawPath.slice(normalizedPrefix.length) : rawPath;
    if (!relPath || relPath.endsWith("/") || seen.has(relPath)) continue;
    seen.add(relPath);
    let prevRelPath: string | undefined;
    if (rawOrigPath) {
      const strippedOrig =
        normalizedPrefix && rawOrigPath.startsWith(normalizedPrefix)
          ? rawOrigPath.slice(normalizedPrefix.length)
          : normalizedPrefix
            ? undefined
            : rawOrigPath;
      if (strippedOrig && !strippedOrig.endsWith("/") && strippedOrig !== relPath) {
        prevRelPath = strippedOrig;
      }
    }
    entries.push({ relPath, ...(prevRelPath ? { prevRelPath } : {}), status });
  }

  return entries;
}

function isContainedIn(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

async function resolveWorkspaceGitTarget(
  root: string,
  relPath: string,
): Promise<{ readonly realPath?: string; readonly posixRelPath: string }> {
  if (
    relPath.length === 0 ||
    relPath.includes("\0") ||
    isAbsolute(relPath) ||
    relPath.split(/[/\\]/).includes("..")
  ) {
    throw new EngineError(400, "invalid_path", `Invalid workspace file path: ${relPath}`);
  }
  const resolvedRoot = resolve(root);
  const candidate = resolve(resolvedRoot, relPath);
  if (!isContainedIn(resolvedRoot, candidate)) {
    throw new EngineError(400, "invalid_path", `Path escapes workspace: ${relPath}`);
  }
  const posixRelPath = relative(resolvedRoot, candidate).split(sep).join("/");
  if (!posixRelPath || posixRelPath.startsWith("..")) {
    throw new EngineError(400, "invalid_path", `Invalid workspace file path: ${relPath}`);
  }

  try {
    const realPath = await resolveInsideWorkspace(root, relPath);
    return { realPath, posixRelPath };
  } catch (error) {
    if (!(error instanceof EngineError) || error.code !== "file_not_found") {
      throw error;
    }
    const realRoot = await realpath(resolvedRoot).catch(() => {
      throw new EngineError(422, "workspace_unreadable", `Workspace path is unreadable: ${root}`);
    });
    let ancestor = dirname(candidate);
    while (true) {
      try {
        const realAncestor = await realpath(ancestor);
        if (!isContainedIn(realRoot, realAncestor)) {
          throw new EngineError(400, "invalid_path", `Symlink escapes workspace: ${relPath}`);
        }
        break;
      } catch (ancestorError) {
        if (ancestorError instanceof EngineError) throw ancestorError;
        const parent = dirname(ancestor);
        if (parent === ancestor || !isContainedIn(resolvedRoot, parent)) {
          throw new EngineError(400, "invalid_path", `Invalid workspace file path: ${relPath}`);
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
  const lines = res.stdout.replace(/\r\n/g, "\n").split("\n");
  if ((lines[0] ?? "").trim() !== "true") {
    return { isGitRepo: false, prefix: "" };
  }
  return { isGitRepo: true, prefix: (lines[1] ?? "").trim() };
}

function getSingleWorkspaceGitStatus(workspace: number, root: string): Promise<WorkspaceGitStatus> {
  const resolvedRoot = resolve(root);
  const key = `${workspace}\0${resolvedRoot}`;
  const pending = inflightWorkspaceStatus.get(key);
  if (pending !== undefined) return pending;
  const run = (async (): Promise<WorkspaceGitStatus> => {
    const [repo, statusRes] = await Promise.all([
      detectGitRepo(resolvedRoot),
      runGit(resolvedRoot, ["status", "--porcelain=v1", "-z", "-uall", "--", "."]),
    ]);
    if (!repo.isGitRepo || !statusRes.ok) {
      return { workspace, isGitRepo: false, entries: [] };
    }
    return {
      workspace,
      isGitRepo: true,
      entries: parseGitStatusPorcelain(statusRes.stdout, repo.prefix),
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
  const handle = await open(realPath, "r").catch(() => {
    throw new EngineError(404, "file_not_found", `Workspace file not found: ${relPath}`);
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      return { diff: "", binary: false, truncated: false };
    }
    const readSize = Math.min(info.size, MAX_DIFF_BYTES + 1);
    const buffer = Buffer.alloc(readSize);
    let offset = 0;
    while (offset < readSize) {
      const { bytesRead } = await handle.read(buffer, offset, readSize - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const data = buffer.subarray(0, offset);
    const decoded = decodeUtf8OrBinary(data);
    if (decoded.kind === "binary") {
      return { diff: "", binary: true, truncated: false };
    }
    const overshot = info.size > MAX_DIFF_BYTES;
    const synthesized = synthesizeUntrackedDiff(relPath, decoded.text);
    const truncated = overshot || synthesized.truncated;
    return {
      diff: synthesized.diff,
      ...(!overshot ? { oldContent: null, newContent: decoded.text } : {}),
      binary: false,
      truncated,
    };
  } finally {
    await handle.close();
  }
}

export async function getWorkspaceGitDiff(
  workspaces: readonly string[],
  workspaceParam: string | null,
  relPathParam: string | null,
): Promise<WorkspaceGitDiffResponse> {
  if (workspaceParam === null || !/^\d+$/.test(workspaceParam) || relPathParam === null) {
    throw new EngineError(400, "invalid_request", "workspace index and relPath are required");
  }
  const workspace = Number(workspaceParam);
  const root = workspaces[workspace];
  if (root === undefined) {
    throw new EngineError(400, "invalid_workspace", "Unknown workspace index");
  }

  const resolvedRoot = resolve(root);
  const { realPath, posixRelPath } = await resolveWorkspaceGitTarget(resolvedRoot, relPathParam);
  const [{ isGitRepo, prefix }, wsStatus] = await Promise.all([
    detectGitRepo(resolvedRoot),
    getSingleWorkspaceGitStatus(workspace, resolvedRoot),
  ]);
  if (!isGitRepo) {
    return { workspace, relPath: posixRelPath, diff: "", binary: false, truncated: false };
  }
  const entry = wsStatus.entries.find((item) => item.relPath === posixRelPath);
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

  const normalizedPrefix = prefix.replaceAll("\\", "/").replace(/^\/+/, "");
  const headRepoPath = `${normalizedPrefix}${prevRelPath ?? posixRelPath}`;
  const diffTargets = prevRelPath ? [prevRelPath, posixRelPath] : [posixRelPath];

  const [oldBlob, newBlob, initialDiffRes] = await Promise.all([
    readGitHeadBlob(resolvedRoot, headRepoPath),
    realPath ? readWorkspaceBlob(realPath) : Promise.resolve<TextBlobResult>({ kind: "missing" }),
    runGit(resolvedRoot, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "-M",
      "HEAD",
      "--",
      ...diffTargets,
    ]),
  ]);

  let diffRes = initialDiffRes;
  if (
    !diffRes.ok &&
    /unknown revision|ambiguous argument 'HEAD'|bad revision/i.test(diffRes.stderr)
  ) {
    const cached = await runGit(resolvedRoot, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "-M",
      "--cached",
      "--",
      ...diffTargets,
    ]);
    diffRes =
      cached.ok && cached.stdout.length > 0
        ? cached
        : await runGit(resolvedRoot, [
            "diff",
            "--no-color",
            "--no-ext-diff",
            "-M",
            "--",
            ...diffTargets,
          ]);
  }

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
      truncated: false,
    };
  }

  const canProvideFullContents =
    oldBlob.kind !== "too-large" &&
    newBlob.kind !== "too-large" &&
    (oldBlob.kind === "text" || newBlob.kind === "text");
  const oldContent = canProvideFullContents
    ? oldBlob.kind === "text"
      ? oldBlob.text
      : null
    : undefined;
  const newContent = canProvideFullContents
    ? newBlob.kind === "text"
      ? newBlob.text
      : null
    : undefined;
  const hasFullContentDiff =
    canProvideFullContents && (oldContent !== newContent || prevRelPath !== undefined);

  if (!diffRes.ok) {
    return {
      workspace,
      relPath: posixRelPath,
      ...meta,
      diff: "",
      ...(hasFullContentDiff ? { oldContent, newContent } : {}),
      binary: false,
      truncated: false,
    };
  }

  const capped = truncateDiff(diffRes.stdout);
  return {
    workspace,
    relPath: posixRelPath,
    ...meta,
    diff: capped.diff,
    ...(hasFullContentDiff ? { oldContent, newContent } : {}),
    binary: false,
    truncated: hasFullContentDiff ? false : capped.truncated,
  };
}
