import type { Ticket, TodayPage } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

export type Revision = { readonly revision: number; readonly updatedAt: number };

export function nextRevision(item: Revision, updatedAt = Date.now()): Revision {
  return { revision: item.revision + 1, updatedAt };
}

export function assertExpectedRevision(
  label: string,
  currentRevision: number,
  expectedRevision: number | undefined,
  snapshot: () => Ticket | TodayPage,
): void {
  if (expectedRevision === undefined || expectedRevision === currentRevision) return;
  throw new ProjectError(
    "revision_conflict",
    `${label} changed since revision ${expectedRevision}; current revision is ${currentRevision}.`,
    { currentRevision, current: snapshot() },
  );
}
