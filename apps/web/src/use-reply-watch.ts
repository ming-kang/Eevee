import type { ProjectId } from "@eevee/protocol";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ProjectActivity } from "./project-activity.ts";
import { type ReplyWatch, replyReads, watchReplies } from "./reply-reads.ts";

const READ_AFTER_MS = 1000;

function subscribeVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

export const useReplyReads = () => useSyncExternalStore(replyReads.subscribe, replyReads.snapshot);

export function useReplyWatch(
  projectId: ProjectId,
  summary: ProjectActivity[string] | undefined,
  routerShown: boolean,
) {
  const read = useReplyReads()[projectId];
  const visible = useSyncExternalStore(subscribeVisibility, () => !document.hidden);
  const watching = routerShown && visible;
  const latest = summary?.lastRouterReplyAt ?? 0;
  const known = summary !== undefined && read !== undefined;
  const [watch, setWatch] = useState<ReplyWatch>();
  if (known && (watch?.latest !== latest || watch.watching !== watching))
    setWatch(watchReplies(watch, { latest, read, watching }));
  const unread = known && latest > read;
  useEffect(() => {
    if (!watching || !unread) return;
    const timer = setTimeout(() => replyReads.mark(projectId, latest), READ_AFTER_MS);
    return () => clearTimeout(timer);
  }, [projectId, watching, unread, latest]);
  return { unread: unread && !watching, missedSince: watch?.missedSince };
}
