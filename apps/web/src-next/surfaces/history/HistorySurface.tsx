import { useRef } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { useQuery } from "../../lib/use-query.ts";
import { useProjectRoute } from "../../router-store.ts";
import { EmptyState, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";

export function HistorySurface({ active }: SurfaceProps) {
  const { projectId } = useProjectRoute();
  const { data, error, refresh } = useQuery(projectId, active, (signal) =>
    client.getRouterTurns(projectId, { limit: 40 }, signal),
  );
  const locale = useLocale();
  const scroll = useRef<HTMLDivElement>(null);
  useScrollMemory(`${projectId}/history`, scroll, active && !!data);
  return (
    <div className="panel-scroll" ref={scroll}>
      {error !== undefined && <ErrorBanner error={error} onRetry={refresh} />}
      {!data && !error && (
        <div className="panel-inset">
          <Spinner />
        </div>
      )}
      {data && !data.rows.length && (
        <EmptyState title={pickLabel(locale, "暂无历史记录", "No history")} />
      )}
      {data && (
        <div className="panel-list">
          {data.rows.toReversed().map((row) => (
            <article key={row.entryId} className="panel-inset">
              <time className="panel-meta">{new Date(row.at).toLocaleString(locale)}</time>
              <p className="panel-prose">
                {row.preview || pickLabel(locale, "附件", "Attachment")}
              </p>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
