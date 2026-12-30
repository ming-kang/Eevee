export type WorkspaceRoot = { key: string; path: string };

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

export function rootLabels(roots?: readonly WorkspaceRoot[]) {
  const result = new Map<string, string>();
  if (!roots?.length) return result;
  const tails = shortestUniqueSuffixes(roots.map((root) => suffixTails(pathSegments(root.path))));
  roots.forEach((root, index) => {
    const label = tails[index] ?? root.path;
    result.set(root.key, label);
  });
  return result;
}
