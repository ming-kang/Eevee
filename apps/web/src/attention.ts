import type { ProjectActivitySummary, ProjectId } from "@eevee/protocol";
import type { ProjectActivity } from "./project-activity.ts";
import { readStorage, writeStorage } from "./storage.ts";

const NOTIFICATIONS_STORAGE_KEY = "eevee:browser-notifications";
const OFFER_STORAGE_KEY = "eevee:notification-offer";

export function notificationsEnabled(storage?: Pick<Storage, "getItem">): boolean {
  return readStorage(NOTIFICATIONS_STORAGE_KEY, storage) === "1";
}

export function setNotificationsEnabled(enabled: boolean, storage?: Pick<Storage, "setItem">) {
  writeStorage(NOTIFICATIONS_STORAGE_KEY, enabled ? "1" : "0", storage);
}

export async function requestNotifications(): Promise<"on" | "blocked" | "undecided"> {
  const permission =
    Notification.permission === "default"
      ? await Notification.requestPermission()
      : Notification.permission;
  if (permission !== "granted") return permission === "denied" ? "blocked" : "undecided";
  setNotificationsEnabled(true);
  return "on";
}

export function canOfferNotifications() {
  return (
    typeof Notification !== "undefined" &&
    Notification.permission === "default" &&
    readStorage(OFFER_STORAGE_KEY) === null &&
    !notificationsEnabled()
  );
}

export function closeNotificationOffer() {
  writeStorage(OFFER_STORAGE_KEY, "closed");
}

export function attentionBadge(activity: ProjectActivity): number {
  let total = 0;
  for (const summary of Object.values(activity)) total += summary.pendingQuestionCount;
  return total;
}

export type AttentionEvent =
  | {
      kind: "question";
      projectId: ProjectId;
      count: number;
      question?: ProjectActivitySummary["latestQuestion"];
    }
  | { kind: "router-reply"; projectId: ProjectId; text?: string }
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
        ...(summary.latestQuestion && { question: summary.latestQuestion }),
      });
    if (summary.routerActivity === "failed" && before.routerActivity !== "failed")
      events.push({ kind: "router-failed", projectId });
    if (!asked && (summary.lastRouterReplyAt ?? 0) > (before.lastRouterReplyAt ?? 0))
      events.push({
        kind: "router-reply",
        projectId,
        ...(summary.lastRouterReply && { text: summary.lastRouterReply }),
      });
  }
  return events;
}

export function attentionChannel(
  event: AttentionEvent,
  page: { focused: boolean; activeId?: ProjectId; notifications: boolean },
): "notification" | "toast" | undefined {
  if (!page.focused && page.notifications) return "notification";
  if (event.kind === "router-reply" || event.projectId === page.activeId) return undefined;
  return "toast";
}

export function attentionTitle(badge: number, ...names: readonly (string | undefined)[]): string {
  const known = names.filter(Boolean);
  const title = (known.length > 1 ? known : [...known, "Eevee"]).join(" · ");
  return badge > 0 ? `(${badge}) ${title}` : title;
}

export function notifyAttention(title: string, body: string, tag: string, open: () => void) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const notification = new Notification(title, { body, tag });
    notification.onclick = () => {
      window.focus();
      notification.close();
      open();
    };
  } catch {}
}
