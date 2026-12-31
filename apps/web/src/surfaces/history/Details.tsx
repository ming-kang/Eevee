import {
  extractContentText,
  isCompactionEntry,
  type ProjectId,
  parseCompaction,
} from "@eevee/protocol";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { ErrorBanner, Spinner } from "../../ui/index.ts";
import { HistoryMarkdown } from "./HistoryMedia.tsx";
import { useLabels } from "./labels.ts";
import { readEntry } from "./lookup.ts";

type Props = {
  projectId: ProjectId;
  target: { conversationId: number; entryId: number };
  active: boolean;
};

export function SummaryDetails({ projectId, target, active }: Props) {
  const t = useLabels();
  const { data, error, refresh } = useQuery(
    JSON.stringify([projectId, target]),
    active,
    async (signal) => {
      const row = await readEntry(
        (options) => client.listAgentEntries(projectId, { kind: "router" }, options),
        target,
        signal,
      );
      const raw = row && isCompactionEntry(row) ? extractContentText(row.model?.[0]?.content) : "";
      return { summary: raw && parseCompaction(raw) };
    },
  );
  if (error !== undefined) return <ErrorBanner error={error} onRetry={refresh} />;
  if (!data) return <Spinner />;
  if (!data.summary) return <ErrorBanner error={t.unavailable} onRetry={refresh} />;
  const { summary } = data;
  return (
    <div className="hs-detail">
      <div data-entry-id={target.entryId} data-conversation-id={target.conversationId}>
        <HistoryMarkdown entryId={target.entryId} projectId={projectId} text={summary.text} />
      </div>
      {summary.sections.map((section) => (
        <details key={section.kind}>
          <summary>{section.ticketId ?? section.kind}</summary>
          <div data-entry-id={target.entryId} data-conversation-id={target.conversationId}>
            <HistoryMarkdown entryId={target.entryId} text={section.text} projectId={projectId} />
          </div>
        </details>
      ))}
      {!!summary.files?.paths.length && <pre>{summary.files.paths.join("\n")}</pre>}
    </div>
  );
}
