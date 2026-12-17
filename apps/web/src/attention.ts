import type { ProjectActivity } from "./project-activity.ts";
import { readStorage, writeStorage } from "./storage.ts";

const NOTIFICATIONS_STORAGE_KEY = "eevee:browser-notifications";

export function notificationsEnabled(storage?: Pick<Storage, "getItem">): boolean {
  return readStorage(NOTIFICATIONS_STORAGE_KEY, storage) === "1";
}

export function setNotificationsEnabled(enabled: boolean, storage?: Pick<Storage, "setItem">) {
  writeStorage(NOTIFICATIONS_STORAGE_KEY, enabled ? "1" : "0", storage);
}

export function attentionBadge(activity: ProjectActivity): number {
  let total = 0;
  for (const summary of Object.values(activity)) total += summary.pendingQuestionCount;
  return total;
}

type AttentionEvent =
  | { kind: "question"; projectId: string; count: number }
  | { kind: "ticket-finished"; projectId: string }
  | { kind: "router-failed"; projectId: string };

export function attentionEvents(
  previous: ProjectActivity,
  next: ProjectActivity,
): AttentionEvent[] {
  const events: AttentionEvent[] = [];
  for (const [projectId, summary] of Object.entries(next)) {
    const before = previous[projectId];
    if (!before) continue;
    if (summary.pendingQuestionCount > before.pendingQuestionCount)
      events.push({
        kind: "question",
        projectId,
        count: summary.pendingQuestionCount - before.pendingQuestionCount,
      });
    if (summary.routerActivity === "failed" && before.routerActivity !== "failed")
      events.push({ kind: "router-failed", projectId });
    if ((summary.lastDeliveryAt ?? 0) > (before.lastDeliveryAt ?? 0))
      events.push({ kind: "ticket-finished", projectId });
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
