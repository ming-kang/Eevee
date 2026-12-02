import { useSyncExternalStore } from "react";
import type { PreviewArtifact } from "./artifact-preview.ts";

let current: PreviewArtifact | undefined;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getArtifactPreviewSnapshot(): PreviewArtifact | undefined {
  return current;
}

export function subscribeArtifactPreview(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openArtifactPreview(artifact: PreviewArtifact): void {
  current = artifact;
  emit();
}

export function closeArtifactPreview(): void {
  if (current === undefined) return;
  current = undefined;
  emit();
}

export function useArtifactPreview(): PreviewArtifact | undefined {
  return useSyncExternalStore(
    subscribeArtifactPreview,
    getArtifactPreviewSnapshot,
    getArtifactPreviewSnapshot,
  );
}
