import { parsePatchFiles } from "@pierre/diffs";

export function pierreCacheKey(
  projectId: string,
  workspace: number,
  path: string,
  variant: string,
  content: string,
) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    hash = Math.imul(hash ^ content.charCodeAt(i), 0x01000193);
  }
  return JSON.stringify([projectId, workspace, path, variant, content.length, hash >>> 0]);
}

export function readPatchSections(
  projectId: string,
  workspace: number,
  path: string,
  patch: string,
) {
  if (!patch.trim()) return [];
  return patch.split(/(?=^diff --git )/m).flatMap((raw, index) => {
    const files = parsePatchFiles(raw, {
      cacheKeyPrefix: pierreCacheKey(projectId, workspace, path, `patch:${index}`, raw),
    }).flatMap((entry) => entry.files);
    return files.map((file) => ({ file, raw: files.length === 1 ? raw : "" }));
  });
}
