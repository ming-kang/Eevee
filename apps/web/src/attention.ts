import type { ProjectActivity } from "./project-activity.ts";
import { readStorage, writeStorage } from "./storage.ts";

export const NOTIFICATIONS_STORAGE_KEY = "eevee:browser-notifications";

export function notificationsEnabled(storage?: Pick<Storage, "getItem">): boolean {
  return readStorage(NOTIFICATIONS_STORAGE_KEY, storage) === "1";
}

export function setNotificationsEnabled(enabled: boolean, storage?: Pick<Storage, "setItem">) {
  writeStorage(NOTIFICATIONS_STORAGE_KEY, enabled ? "1" : "0", storage);
}

export function attentionBadge(activity: ProjectActivity): number {
  let total = 0;
  for (const summary of Object.values(activity)) total += summary.pendingInboxCount;
  return total;
}

export type AttentionEvent =
  | { kind: "inbox"; projectId: string; count: number }
  | { kind: "worker-finished"; projectId: string }
  | { kind: "worker-failed"; projectId: string };

export function attentionEvents(
  previous: ProjectActivity,
  next: ProjectActivity,
): AttentionEvent[] {
  const events: AttentionEvent[] = [];
  for (const [projectId, summary] of Object.entries(next)) {
    const before = previous[projectId];
    if (!before) continue;
    if (summary.pendingInboxCount > before.pendingInboxCount)
      events.push({
        kind: "inbox",
        projectId,
        count: summary.pendingInboxCount - before.pendingInboxCount,
      });
    if (summary.failedCount > before.failedCount) events.push({ kind: "worker-failed", projectId });
    else if (summary.runningWorkerCount < before.runningWorkerCount)
      events.push({ kind: "worker-finished", projectId });
  }
  return events;
}

export function attentionTitle(badge: number): string {
  return badge > 0 ? `(${badge}) Eevee` : "Eevee";
}

export function notifyAttention(title: string, body: string, tag: string) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  new Notification(title, { body, tag });
}
