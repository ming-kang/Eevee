import type { ConversationViewPayload, ProjectId } from "@eevee/protocol";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api } from "./api.ts";
import { hasArrived, type PendingAsk } from "./file-threads.ts";
import { type Annotation, annotationBlock } from "./quote.ts";

const NONE: readonly PendingAsk[] = [];
const waiting = new Map<ProjectId, readonly PendingAsk[]>();
const listeners = new Set<() => void>();

function change(
  projectId: ProjectId,
  next: (asks: readonly PendingAsk[]) => readonly PendingAsk[],
) {
  const asks = next(waiting.get(projectId) ?? NONE);
  if (asks.length) waiting.set(projectId, asks);
  else waiting.delete(projectId);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function deliver(projectId: ProjectId, ask: PendingAsk) {
  const { requestId, text } = ask;
  api
    .sendRouterMessage(projectId, { text, mode: "followUp", requestId })
    .catch(() =>
      change(projectId, (asks) =>
        asks.map((item) => (item.requestId === requestId ? { ...item, failed: true } : item)),
      ),
    );
}

export function useRouterAsks(projectId: ProjectId, view: ConversationViewPayload | undefined) {
  const asks = useSyncExternalStore(subscribe, () => waiting.get(projectId) ?? NONE);
  useEffect(() => {
    if (asks.some((ask) => hasArrived(ask, view)))
      change(projectId, (current) => current.filter((ask) => !hasArrived(ask, view)));
  }, [projectId, asks, view]);
  const after = view?.entries.at(-1)?.id ?? 0;
  const ask = useCallback(
    (item: Annotation) => {
      const pending: PendingAsk = {
        requestId: crypto.randomUUID(),
        text: annotationBlock([item]),
        after,
      };
      change(projectId, (current) => [...current, pending]);
      deliver(projectId, pending);
    },
    [projectId, after],
  );
  const retry = useCallback(
    (requestId: string) => {
      const failed = waiting.get(projectId)?.find((item) => item.requestId === requestId);
      if (!failed) return;
      const { failed: _, ...again } = failed;
      change(projectId, (current) =>
        current.map((item) => (item.requestId === requestId ? again : item)),
      );
      deliver(projectId, again);
    },
    [projectId],
  );
  const discard = useCallback(
    (requestId: string) =>
      change(projectId, (current) => current.filter((item) => item.requestId !== requestId)),
    [projectId],
  );
  return { asks, ask, retry, discard };
}
