import type { Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

export type PromptContextOptions = {
  readonly globalDir?: string;
  readonly userHomeDir?: string | null;
  readonly workspaces?: readonly string[];
};

export type GitPaths = {
  readonly repoDir: string;
  readonly commonGitDir: string;
};

export type ResolvedWorkspace = {
  readonly resolved: string;
  readonly canonical: string;
  readonly canonicalKey: string;
  readonly gitPaths: GitPaths | undefined;
  readonly rootToLeafAncestors: readonly string[];
};

export async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export async function statTarget(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch {
    return undefined;
  }
}

export async function isFile(path: string): Promise<boolean> {
  return (await statTarget(path))?.isFile() === true;
}

export async function pathExists(path: string): Promise<boolean> {
  return (await statTarget(path)) !== undefined;
}

export async function canonicalizePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

export function pathKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function pathsEqual(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

export function isPathWithin(parent: string, child: string): boolean {
  const parentKey = pathKey(parent);
  const childKey = pathKey(child);
  if (childKey === parentKey) return true;
  return childKey.startsWith(parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`);
}

export function ancestorsOf(dir: string): string[] {
  const chain: string[] = [];
  let current = resolve(dir);
  while (true) {
    chain.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain.reverse();
}

export async function findGitPaths(cwd: string): Promise<GitPaths | undefined> {
  let dir = resolve(cwd);
  while (true) {
    const gitPath = join(dir, ".git");
    const info = await statTarget(gitPath);
    if (info !== undefined) {
      try {
        if (info.isFile()) {
          const content = (await readTextFile(gitPath))?.trim() ?? "";
          const match = /^gitdir:\s*(.+)$/im.exec(content);
          if (match?.[1] !== undefined) {
            const gitDir = resolve(dir, match[1].trim());
            if (!(await pathExists(join(gitDir, "HEAD")))) return undefined;
            const commonDirRaw = await readTextFile(join(gitDir, "commondir"));
            const commonGitDir =
              commonDirRaw !== undefined && commonDirRaw.trim() !== ""
                ? resolve(gitDir, commonDirRaw.trim())
                : gitDir;
            return { repoDir: dir, commonGitDir };
          }
        } else if (info.isDirectory()) {
          if (!(await pathExists(join(gitPath, "HEAD")))) return undefined;
          return { repoDir: dir, commonGitDir: gitPath };
        }
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export async function resolveWorkspaces(
  rawWorkspaces: readonly string[] | undefined,
): Promise<ResolvedWorkspace[]> {
  if (rawWorkspaces === undefined || rawWorkspaces.length === 0) return [];
  const resolvedEntries = await Promise.all(
    rawWorkspaces.map(async (raw) => {
      const resolved = resolve(raw);
      const canonical = await canonicalizePath(resolved);
      return { resolved, canonical, canonicalKey: pathKey(canonical) };
    }),
  );
  const unique: { resolved: string; canonical: string; canonicalKey: string }[] = [];
  const seen = new Set<string>();
  for (const entry of resolvedEntries) {
    if (seen.has(entry.canonicalKey)) continue;
    seen.add(entry.canonicalKey);
    unique.push(entry);
  }
  return Promise.all(
    unique.map(async (entry) => ({
      ...entry,
      gitPaths: await findGitPaths(entry.resolved),
      rootToLeafAncestors: ancestorsOf(entry.resolved),
    })),
  );
}
