import { ProjectError } from "./errors.ts";

export type Revisioned = { revision?: number };

export function withRevision<T extends Revisioned>(item: T): T & { revision: number } {
  return { ...item, revision: item.revision ?? 1 };
}

export function assertExpectedRevision<T extends Revisioned>(
  label: string,
  item: T,
  expectedRevision: number | undefined,
): void {
  const revision = item.revision ?? 1;
  if (expectedRevision === undefined || expectedRevision === revision) return;
  throw new ProjectError(
    "revision_conflict",
    `${label} changed since revision ${expectedRevision}; current revision is ${revision}.`,
    { currentRevision: revision, current: withRevision(JSON.parse(JSON.stringify(item)) as T) },
  );
}

export function bumpRevision(item: Revisioned, now = Date.now()): void {
  item.revision = (item.revision ?? 1) + 1;
  if ("updatedAt" in item) (item as { updatedAt: number }).updatedAt = now;
}
