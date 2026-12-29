import { useEffect, useEffectEvent, useRef } from "react";
import { useLocale } from "../i18n.ts";
import { runAction } from "../lib/workbench-actions.ts";
import { getRoute, navigate } from "../router-store.ts";
import type { ProjectsSnapshot } from "../store/projects-store.ts";
import { pushToast } from "../ui/index.ts";
import { type Activity, activityTarget, changes, channel } from "./activity.ts";
import { labels } from "./labels.ts";

function enabled() {
  try {
    return localStorage.getItem("eevee:browser-notifications");
  } catch {
    return null;
  }
}

function open(event: Activity) {
  navigate(activityTarget(event, getRoute()));
  const destination = getRoute();
  requestAnimationFrame(() => {
    if (getRoute() === destination) runAction("show-chat");
  });
}

export function useNotifications(
  projects: ProjectsSnapshot["projects"],
  summaries: ProjectsSnapshot["summaries"],
) {
  const previous = useRef(summaries);
  const t = labels[useLocale()];
  const announce = useEffectEvent((event: Activity) => {
    const { projectId, kind, text } = event;
    const focused = document.hasFocus() && !document.hidden;
    const delivery = channel(
      event,
      getRoute().projectId,
      focused,
      enabled(),
      globalThis.Notification?.permission,
    );
    if (!delivery) return;
    const name = projects.find((project) => project.id === projectId)?.title ?? "Eevee";
    const message = t[kind];
    if (delivery === "toast") {
      pushToast({
        title: `${name} · ${message}`,
        detail: text,
        action: { label: t.open, run: () => open(event) },
      });
      return;
    }
    try {
      const notification = new Notification(name, {
        body: text ? `${message}\n${text}` : message,
        tag: `${projectId}:${kind}`,
      });
      notification.onclick = () => {
        window.focus();
        notification.close();
        open(event);
      };
    } catch {}
  });
  useEffect(() => {
    const events = changes(previous.current, summaries);
    previous.current = summaries;
    for (const event of events) announce(event);
  }, [summaries]);
}
