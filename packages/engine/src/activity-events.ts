import type { ProjectActivitySummary, ProjectId } from "@eevee/protocol";

export type ProjectActivityEvent =
  | {
      readonly type: "summary";
      readonly projectId: ProjectId;
      readonly summary: ProjectActivitySummary;
    }
  | { readonly type: "updated"; readonly projectId: ProjectId }
  | { readonly type: "removed"; readonly projectId: ProjectId };

export function notify<T>(listeners: Set<(item: T) => void>, item: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(item);
    } catch (error) {
      console.error(error);
    }
  }
}
