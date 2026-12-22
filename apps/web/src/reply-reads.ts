import type { ProjectId } from "@eevee/protocol";
import type { ProjectActivity } from "./project-activity.ts";
import { readStorageJson, writeStorage } from "./storage.ts";
import type { TranscriptItem } from "./transcript.ts";

export const REPLY_READS_KEY = "eevee:reply-reads";

export type ReplyReads = Readonly<Record<string, number>>;
type ReadStore = Pick<Storage, "getItem" | "setItem">;

function parseReads(value: unknown): ReplyReads {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, at]) => typeof at === "number" && Number.isFinite(at)),
  );
}

export function createReplyReads(storage?: ReadStore) {
  const listeners = new Set<() => void>();
  let reads: ReplyReads | undefined;
  const snapshot = () => {
    reads ??= parseReads(readStorageJson(REPLY_READS_KEY, storage));
    return reads;
  };
  const reload = () => {
    reads = undefined;
    for (const listener of listeners) listener();
  };
  const save = (change: (current: ReplyReads) => ReplyReads) => {
    const stored = parseReads(readStorageJson(REPLY_READS_KEY, storage));
    const next = change({ ...snapshot(), ...stored });
    writeStorage(REPLY_READS_KEY, JSON.stringify(next), storage);
    reads = next;
    for (const listener of listeners) listener();
  };
  return {
    snapshot,
    reload,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    adopt(activity: ProjectActivity) {
      const fresh = Object.values(activity).filter(
        ({ projectId }) => snapshot()[projectId] === undefined,
      );
      if (!fresh.length) return;
      save((current) => ({
        ...Object.fromEntries(
          fresh.map(({ projectId, lastRouterReplyAt }) => [projectId, lastRouterReplyAt ?? 0]),
        ),
        ...current,
      }));
    },
    mark(projectId: ProjectId, at: number) {
      if (at <= (snapshot()[projectId] ?? 0)) return;
      save((current) => ({ ...current, [projectId]: Math.max(at, current[projectId] ?? 0) }));
    },
    forget(projectId: ProjectId) {
      if (snapshot()[projectId] === undefined) return;
      save(({ [projectId]: _, ...rest }) => rest);
    },
  };
}

export const replyReads = createReplyReads();

export function hasUnreadReply(summary: ProjectActivity[string] | undefined, reads: ReplyReads) {
  if (!summary) return false;
  return (summary.lastRouterReplyAt ?? 0) > (reads[summary.projectId] ?? Number.POSITIVE_INFINITY);
}

export type ReplyWatch = {
  readonly latest: number;
  readonly watching: boolean;
  readonly missedSince?: number;
};

export function watchReplies(
  previous: ReplyWatch | undefined,
  { latest, read, watching }: { latest: number; read: number; watching: boolean },
): ReplyWatch {
  const unread = latest > read;
  const missed = unread && latest !== previous?.latest && !previous?.watching;
  const returned = watching && !previous?.watching;
  const missedSince = missed ? read : returned && !unread ? undefined : previous?.missedSince;
  return { latest, watching, ...(missedSince !== undefined && { missedSince }) };
}

export function firstMissedKey(items: readonly TranscriptItem[], since: number | undefined) {
  if (since === undefined) return undefined;
  let index = items.findIndex((item) => item.kind === "assistant" && (item.at ?? 0) > since);
  while (items[index - 1]?.kind === "worked") index--;
  return items[index]?.key;
}
