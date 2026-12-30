import type { TranscriptItem } from "@eevee/protocol";
import { useEffect, useMemo, useState } from "react";
import { client } from "../../lib/client.ts";
import type { Context } from "./context.tsx";
import { projectHistory } from "./timeline.ts";

export function useHistory(
  { projectId, owner, conversationId }: Context,
  items: readonly TranscriptItem[],
) {
  const [reports, setReports] = useState(() => new Map<number, string | null>());
  const [error, setError] = useState<unknown>();
  const history = useMemo(() => projectHistory(items, reports), [items, reports]);
  const missing = history.missingReports;
  const worker = owner.kind === "worker" ? owner : undefined;
  useEffect(() => {
    if (!worker) return;
    if (reports.size) {
      const ids = new Set<number>(
        items.flatMap((item) => (item.kind === "entry" ? [item.entry.id] : [])),
      );
      const retained = new Map([...reports].filter(([id]) => ids.has(id)));
      if (retained.size !== reports.size) {
        setReports(retained);
        return;
      }
    }
    if (!missing.size) {
      setError(undefined);
      return;
    }
    if (error !== undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all(
      [...missing].slice(0, 4).map(async (entryId) => {
        const page = await client.getWorkerMessages(
          projectId,
          worker.ticketId,
          worker.workerId,
          { entryId, limit: 1, includeBody: true },
          signal,
        );
        const row = page.rows[0];
        const body =
          page.conversationId === conversationId &&
          row?.kind === "report" &&
          row.entryId === entryId
            ? row.body
            : undefined;
        return [entryId, body ?? null] as const;
      }),
    ).then(
      (batch) => {
        if (!signal.aborted) setReports(new Map([...reports, ...batch]));
      },
      (err) => {
        if (!signal.aborted) setError(err);
      },
    );
    return () => controller.abort();
  }, [worker, projectId, conversationId, items, missing, reports, error]);
  return {
    history,
    waiting: worker ? missing : undefined,
    error,
    retry: () => setError(undefined),
  };
}
