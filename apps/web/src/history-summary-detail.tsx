import type { ProjectId } from "@eevee/protocol";
import { useCallback, useState } from "react";
import { api, useQuery } from "./api.ts";
import { loadHistorySummary } from "./history-summary-lookup.ts";
import { useI18n } from "./i18n.tsx";
import type { Quote } from "./quote.ts";
import { SummaryContent } from "./transcript-compaction.tsx";
import { ErrorLine, Loading } from "./ui.tsx";

type SummaryProps = {
  projectId: ProjectId;
  entryId: number;
  conversationId: number;
  quote?: Quote;
  query?: string;
};

export function HistorySummaryDetail(props: SummaryProps) {
  return <Summary key={`${props.projectId}:${props.conversationId}:${props.entryId}`} {...props} />;
}

function Summary({ projectId, entryId, conversationId, quote, query = "" }: SummaryProps) {
  const { t } = useI18n();
  const [attempt, retry] = useState(0);
  const load = useCallback(
    async (signal: AbortSignal) => ({
      item: await loadHistorySummary(
        (options) => api.listAgentEntries(projectId, { kind: "router" }, options),
        entryId,
        conversationId,
        signal,
      ),
    }),
    [projectId, entryId, conversationId],
  );
  const { data, error } = useQuery(load, attempt);
  if (!data && !error) return <Loading />;
  if (error || !data?.item)
    return (
      <div className="history-tool-detail">
        {error ? (
          <ErrorLine message={error} />
        ) : (
          <p className="history-tool-note">{t("Couldn’t find this conversation summary.")}</p>
        )}
        <button type="button" className="history-tool-action" onClick={() => retry(attempt + 1)}>
          {t("Retry")}
        </button>
      </div>
    );
  const { item } = data;
  const term = query.replaceAll('"', "").trim();
  return (
    <div className="history-summary-detail">
      <SummaryContent
        projectId={projectId}
        item={item}
        quote={quote}
        source={{ kind: "message", conversationId, key: item.key }}
        query={term}
        occurrence={term ? 0 : undefined}
      />
    </div>
  );
}
