import { ProjectError } from "./errors.ts";

type Revisioned = { revision: number; updatedAt: number };

export function assertExpectedRevision(
  label: string,
  item: Revisioned,
  expectedRevision: number | undefined,
): void {
  if (expectedRevision === undefined || expectedRevision === item.revision) return;
  throw new ProjectError(
    "revision_conflict",
    `${label} changed since revision ${expectedRevision}; current revision is ${item.revision}.`,
    { currentRevision: item.revision, current: JSON.parse(JSON.stringify(item)) },
  );
}

export function bumpRevision(item: Revisioned, now = Date.now()): void {
  item.revision += 1;
  item.updatedAt = now;
}
