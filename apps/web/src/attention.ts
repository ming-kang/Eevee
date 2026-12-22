import type { ProjectId } from "@eevee/protocol";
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
  | { kind: "question"; projectId: ProjectId; count: number }
  | { kind: "router-reply"; projectId: ProjectId }
  | { kind: "router-failed"; projectId: ProjectId };

export function attentionEvents(
  previous: ProjectActivity,
  next: ProjectActivity,
): AttentionEvent[] {
  const events: AttentionEvent[] = [];
  for (const summary of Object.values(next)) {
    const { projectId } = summary;
    const before = previous[projectId];
    if (!before) continue;
    const asked = summary.pendingQuestionCount > before.pendingQuestionCount;
    if (asked)
      events.push({
        kind: "question",
        projectId,
        count: summary.pendingQuestionCount - before.pendingQuestionCount,
      });
    if (summary.routerActivity === "failed" && before.routerActivity !== "failed")
      events.push({ kind: "router-failed", projectId });
    if (!asked && (summary.lastRouterReplyAt ?? 0) > (before.lastRouterReplyAt ?? 0))
      events.push({ kind: "router-reply", projectId });
  }
  return events;
}

export function attentionTitle(badge: number, ...names: readonly (string | undefined)[]): string {
  const known = names.filter(Boolean);
  const title = (known.length > 1 ? known : [...known, "Eevee"]).join(" · ");
  return badge > 0 ? `(${badge}) ${title}` : title;
}

export function notifyAttention(title: string, body: string, tag: string) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  new Notification(title, { body, tag });
}
