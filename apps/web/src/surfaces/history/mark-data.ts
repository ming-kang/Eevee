import { type HistoryMark, isHistoryMessage, type ProjectId, type TreeRow } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { client } from "../../lib/client.ts";
import { knownMarks, type MarkValue, markRequest, shareMarks } from "./marks.ts";

type Lookup = (projectId: ProjectId, entryIds: number[]) => Promise<TreeRow[]>;
type Pending = PromiseWithResolvers<TreeRow | undefined>;

export function batchMessages(read: Lookup) {
  const projects = new Map<ProjectId, Map<number, Pending>>();
  async function flush(projectId: ProjectId, requests: Map<number, Pending>) {
    projects.delete(projectId);
    const ids = [...requests.keys()];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      try {
        const rows = await read(projectId, batch);
        const byId = new Map(rows.filter(isHistoryMessage).map((row) => [row.entryId, row]));
        for (const id of batch) requests.get(id)?.resolve(byId.get(id));
      } catch (error) {
        for (const id of batch) requests.get(id)?.reject(error);
      }
    }
  }
  return (projectId: ProjectId, entryId: number) => {
    let requests = projects.get(projectId);
    if (!requests) {
      const next = new Map<number, Pending>();
      requests = next;
      projects.set(projectId, next);
      setTimeout(() => void flush(projectId, next), 0);
    }
    const pending = requests.get(entryId) ?? Promise.withResolvers<TreeRow | undefined>();
    requests.set(entryId, pending);
    return pending.promise;
  };
}

export const lookupMessage = batchMessages(
  async (projectId, entryIds) => (await client.lookupRouterMessages(projectId, { entryIds })).rows,
);

const reads = new Map<string, Promise<HistoryMark[] | undefined>>();
export function loadMarks(projectId: ProjectId, entryId: number) {
  const key = `${projectId}:${entryId}`;
  const current = reads.get(key);
  if (current) return current;
  const before = knownMarks(projectId, entryId);
  const request = lookupMessage(projectId, entryId)
    .then((row) => {
      const latest = knownMarks(projectId, entryId);
      if (before !== latest) return latest;
      if (row) shareMarks(projectId, entryId, row.marks, "read");
      return row?.marks;
    })
    .finally(() => reads.delete(key));
  reads.set(key, request);
  return request;
}

const writes = new Set<string>();
export async function writeMark(
  projectId: ProjectId,
  entryId: number,
  expected: MarkValue | null,
  next: MarkValue | null,
) {
  const key = `${projectId}:${entryId}`;
  if (writes.has(key)) return;
  writes.add(key);
  try {
    const { marks } = await client.markRouterMessage(
      projectId,
      markRequest(entryId, expected, next),
    );
    shareMarks(projectId, entryId, marks);
    return marks;
  } catch (error) {
    if (isApiError(error, "revision_conflict")) {
      const latest = await lookupMessage(projectId, entryId).catch(() => undefined);
      if (latest) shareMarks(projectId, entryId, latest.marks);
    }
    throw error;
  } finally {
    writes.delete(key);
  }
}
