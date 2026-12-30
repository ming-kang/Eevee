import { hash } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, type IgnoreRule } from "@eevee/agent";
import type {
  ProjectDirectoryQuery,
  ProjectDirectoryResponse,
  ProjectId,
  Workspace,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import {
  fileNotFound,
  isBrowsableName,
  isSkippedDirectory,
  outsideWorkspace,
  readIgnoreRule,
  requireWorkspace,
  resolveInsideWorkspace,
  workspaceUnreadableError,
} from "./workspace-files.ts";

const MAX_DEPTH = 64;
const MAX_ENTRIES = 10_000;
const MAX_NAME_BYTES = 2 * 1024 * 1024;
const MAX_RULE_BYTES = 1024 * 1024;
const MAX_CONCURRENT = 8;
const PAGE_SIZE = 200;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function unavailable(path: string) {
  return new EngineError("directory_unavailable", "Directory cannot be browsed", {
    params: { path },
  });
}

function changed() {
  return new EngineError(
    "revision_conflict",
    "Directory or workspace changed; refresh to continue",
  );
}

async function skippedDirectory(root: string, path: string, signal: AbortSignal) {
  const parts = path.split("/");
  if (parts.length > MAX_DEPTH || !parts.every(isBrowsableName)) {
    throw outsideWorkspace("Invalid workspace directory path", path);
  }
  const target = await resolveInsideWorkspace(root, path);
  let dir = await realpath(root);
  if (target !== join(dir, path)) throw unavailable(path);

  const rules: IgnoreRule[] = [];
  let remaining = MAX_RULE_BYTES;
  let base = "";
  let skipped = false;
  for (const name of parts) {
    signal.throwIfAborted();
    const child = join(dir, name);
    if (!(await lstat(child)).isDirectory()) throw unavailable(path);
    const rel = base === "" ? name : `${base}/${name}`;
    if (!skipped) {
      const ignore = await lstat(join(dir, ".gitignore")).catch((error: unknown) => {
        if (errorCode(error) === "ENOENT") return undefined;
        throw error;
      });
      if (ignore?.isFile()) {
        remaining -= ignore.size;
        if (remaining < 0) throw unavailable(path);
        rules.push(await readIgnoreRule(dir, base, signal));
      }
      skipped = isSkippedDirectory(name, rel, rules);
    }
    dir = child;
    base = rel;
  }
  if (!skipped) throw unavailable(path);
  return target;
}

async function version(dir: string) {
  const info = await lstat(dir, { bigint: true });
  if (!info.isDirectory()) throw changed();
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function readPage(
  projectId: ProjectId,
  root: Workspace,
  { path, cursor }: ProjectDirectoryQuery,
  signal: AbortSignal,
): Promise<ProjectDirectoryResponse> {
  const dir = await skippedDirectory(root.path, path, signal);
  const before = await version(dir);
  const children: string[] = [];
  let count = 0;
  let bytes = 0;
  let truncated = false;
  for await (const entry of await opendir(dir)) {
    signal.throwIfAborted();
    count++;
    bytes += Buffer.byteLength(entry.name);
    if (count > MAX_ENTRIES || bytes > MAX_NAME_BYTES) {
      truncated = true;
      break;
    }
    if (!isBrowsableName(entry.name)) continue;
    if (entry.isDirectory()) children.push(`${entry.name}/`);
    else if (entry.isFile()) children.push(entry.name);
  }
  if (before !== (await version(dir)) || dir !== (await resolveInsideWorkspace(root.path, path)))
    throw changed();
  children.sort(
    (a, b) =>
      Number(b.endsWith("/")) - Number(a.endsWith("/")) ||
      collator.compare(a, b) ||
      (a < b ? -1 : a > b ? 1 : 0),
  );
  const scope = hash(
    "sha256",
    JSON.stringify([projectId, root.key, root.binding, dir, before, children]),
    "base64url",
  );
  const offset = cursor === undefined ? 0 : Number(cursor.split(".")[0]);
  if (
    cursor !== undefined &&
    (offset < PAGE_SIZE ||
      offset >= children.length ||
      offset % PAGE_SIZE !== 0 ||
      cursor !== `${offset}.${scope}`)
  )
    throw changed();
  const end = offset + PAGE_SIZE;
  return {
    paths: children.slice(offset, end).map((name) => `${path}/${name}`),
    ...(end < children.length ? { nextCursor: `${end}.${scope}` } : {}),
    truncated,
  };
}

export function createDirectoryBrowser(
  project: (id: ProjectId) => { workspaces: readonly Workspace[] },
) {
  let active = 0;
  return async (projectId: ProjectId, query: ProjectDirectoryQuery, signal: AbortSignal) => {
    signal.throwIfAborted();
    const current = () => requireWorkspace(project(projectId).workspaces, query.workspace);
    const root = current();
    if (root.binding !== query.binding) throw changed();
    if (active >= MAX_CONCURRENT) throw unavailable(query.path);
    active++;
    try {
      const page = await readPage(projectId, root, query, signal);
      signal.throwIfAborted();
      const latest = current();
      if (latest.path !== root.path || latest.binding !== query.binding) throw changed();
      return page;
    } catch (error) {
      if (signal.aborted || error instanceof EngineError) throw error;
      if (errorCode(error) === "ENOENT") throw fileNotFound(query.path);
      throw workspaceUnreadableError(query.path, error);
    } finally {
      active--;
    }
  };
}
