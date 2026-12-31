import type { WorkspaceKey } from "@eevee/protocol";

export type WorkspaceRoot = { key: string; path: string };
export const WORK_ROOT_KEY: WorkspaceKey = "work";

export function pathSegments(path: string) {
  return path.split(/[\\/]/).filter(Boolean);
}

export function suffixTails(segments: readonly string[]) {
  return segments.map((_, index) => segments.slice(index).join("/")).reverse();
}

export function shortestUniqueSuffixes(ladders: readonly (readonly string[])[]) {
  const indices = ladders.map(() => 0);
  for (;;) {
    const labels = ladders.map((ladder, i) => ladder[Math.min(indices[i] ?? 0, ladder.length - 1)]);
    const counts = new Map<string | undefined, number>();
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    let advanced = false;
    ladders.forEach((ladder, i) => {
      const index = indices[i] ?? 0;
      if ((counts.get(labels[i]) ?? 0) > 1 && index < ladder.length - 1) {
        indices[i] = index + 1;
        advanced = true;
      }
    });
    if (!advanced) return ladders.map((ladder, i) => ladder[indices[i] ?? 0]);
  }
}

export function rootPrefix(label?: string) {
  return label ? `${label.replace(/\/$/, "")}/` : "";
}

export function rootLabels(roots?: readonly WorkspaceRoot[], workLabel = "Project files") {
  const result = new Map<string, string>();
  if (!roots?.length) return result;
  const external = roots.filter((root) => root.key !== WORK_ROOT_KEY);
  const tails = shortestUniqueSuffixes(
    external.map((root) => suffixTails(pathSegments(root.path))),
  );
  external.forEach((root, index) => {
    result.set(root.key, tails[index] ?? root.path);
  });
  for (const root of roots) {
    if (root.key === WORK_ROOT_KEY) result.set(root.key, workLabel);
  }
  return result;
}
