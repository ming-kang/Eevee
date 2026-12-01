export function mergeWorkspacePaths(
  existing: readonly string[],
  rawInput: string,
): { readonly next: string[]; readonly added: number; readonly hadDuplicate: boolean } {
  const candidates = rawInput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (candidates.length === 0) {
    return { next: [...existing], added: 0, hadDuplicate: false };
  }
  const seen = new Set(existing);
  const next = [...existing];
  let added = 0;
  let hadDuplicate = false;
  for (const item of candidates) {
    if (seen.has(item)) {
      hadDuplicate = true;
      continue;
    }
    seen.add(item);
    next.push(item);
    added += 1;
  }
  return { next, added, hadDuplicate };
}

export function workspaceFolderName(dirPath: string): string {
  const trimmed = dirPath.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/[\\/]+$/, "");
  if (!stripped) return trimmed;
  const parts = stripped.split(/[\\/]/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? stripped;
}

export function promotePrimaryWorkspace(existing: readonly string[], target: string): string[] {
  if (!existing.includes(target)) return [...existing];
  return [target, ...existing.filter((item) => item !== target)];
}

export function inferProjectNameFromWorkspaces(
  workspaces: readonly string[],
  pendingPath = "",
): string {
  const first = workspaces[0] ?? pendingPath.split(/\r?\n/)[0] ?? "";
  const name = workspaceFolderName(first);
  if (name === "~" || name === "/" || name === "\\" || /^[a-zA-Z]:$/.test(name)) {
    return "";
  }
  return name;
}

export type PathBreadcrumb = {
  readonly label: string;
  readonly path: string;
};

export function splitPathBreadcrumbs(dirPath: string): PathBreadcrumb[] {
  const trimmed = dirPath.trim();
  if (!trimmed) return [];

  const driveMatch = /^([a-zA-Z]:)(?:[\\/](.*))?$/.exec(trimmed);
  if (driveMatch) {
    const drive = driveMatch[1] ?? "";
    const rest = driveMatch[2] ?? "";
    const crumbs: PathBreadcrumb[] = [{ label: drive, path: `${drive}\\` }];
    let current = drive;
    for (const part of rest.split(/[\\/]/)) {
      if (!part) continue;
      current = `${current}\\${part}`;
      crumbs.push({ label: part, path: current });
    }
    return crumbs;
  }

  const uncMatch = /^\\\\([^\\/]+)\\([^\\/]+)(?:\\(.*))?$/.exec(trimmed);
  if (uncMatch) {
    const root = `\\\\${uncMatch[1] ?? ""}\\${uncMatch[2] ?? ""}`;
    const rest = uncMatch[3] ?? "";
    const crumbs: PathBreadcrumb[] = [{ label: root, path: root }];
    let current = root;
    for (const part of rest.split(/[\\/]/)) {
      if (!part) continue;
      current = `${current}\\${part}`;
      crumbs.push({ label: part, path: current });
    }
    return crumbs;
  }

  if (trimmed.startsWith("/")) {
    const crumbs: PathBreadcrumb[] = [{ label: "/", path: "/" }];
    let current = "";
    for (const part of trimmed.split("/")) {
      if (!part) continue;
      current = `${current}/${part}`;
      crumbs.push({ label: part, path: current });
    }
    return crumbs;
  }

  const sep = trimmed.includes("\\") ? "\\" : "/";
  const parts = trimmed.split(/[\\/]/).filter((part) => part.length > 0);
  const crumbs: PathBreadcrumb[] = [];
  let current = "";
  for (const part of parts) {
    current = current ? `${current}${sep}${part}` : part;
    crumbs.push({ label: part, path: current });
  }
  return crumbs;
}
