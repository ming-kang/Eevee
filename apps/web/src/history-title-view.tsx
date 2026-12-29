import { isTreeSearch, type TreePage } from "@eevee/protocol";
import { ArrowLeft, ArrowUpRight, RefreshCw, Search } from "lucide-react";
import { type ReactNode, type RefObject, useState } from "react";
import {
  type HistoryRequest,
  type HistoryState,
  historyTarget,
  treeFocus,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { useRouterConversation } from "./router-conversation.tsx";

function HistoryUpdates({ page, refresh }: { page: TreePage; refresh: () => void }) {
  const { t } = useI18n();
  const { view } = useRouterConversation();
  const latest = view?.entries.at(-1)?.id;
  const [seen, setSeen] = useState({ page, latest });
  if (seen.page !== page || (!seen.latest && latest)) setSeen({ page, latest });
  if (!latest || !seen.latest || latest <= seen.latest) return null;
  return (
    <button
      type="button"
      className="icon"
      aria-label={t("Refresh history")}
      title={t("Refresh history")}
      onClick={refresh}
    >
      <RefreshCw aria-hidden="true" />
    </button>
  );
}

export function HistoryTitle({
  state: { record, results },
  page,
  detail,
  back,
  editing,
  actions,
  onBack,
  refresh,
  focusSearch,
  openOriginal,
}: {
  state: HistoryState;
  page?: TreePage;
  detail?: HistoryRequest;
  back: RefObject<HTMLButtonElement | null>;
  editing: boolean;
  actions?: ReactNode;
  onBack: () => void;
  refresh: () => void;
  focusSearch: () => void;
  openOriginal: (focus: ReturnType<typeof treeFocus>) => void;
}) {
  const { t } = useI18n();
  const isResults = !record && isTreeSearch(results);
  const match = record && page ? historyTarget(page.rows, record.target) : undefined;
  const backLabel = t(
    editing
      ? "Cancel"
      : record?.fromResults
        ? isTreeSearch(results)
          ? "Back to results"
          : "Back to history"
        : "Back",
  );
  const title = t(record ? "Message context" : "Conversation history");
  const original = record && page && detail ? (historyTarget(page.rows, detail) ?? match) : match;
  const destination =
    original && page
      ? treeFocus(
          original,
          page.conversationId,
          original.tools?.find((tool) => tool.id === detail?.toolCallId),
        )
      : undefined;
  const originalTitle =
    destination?.kind === "ticket"
      ? destination.workerId
        ? t("Open worker {id}", { id: destination.workerId })
        : t("Open ticket {id}", { id: destination.ticketId })
      : t("Open in transcript");

  return (
    <header className="history-title">
      <button
        type="button"
        className={record?.fromResults ? "history-back" : "icon"}
        ref={back}
        title={backLabel}
        aria-label={backLabel}
        onClick={onBack}
      >
        <ArrowLeft aria-hidden="true" />
        {record?.fromResults && <span>{backLabel}</span>}
      </button>
      {!record?.fromResults && <h2>{isResults ? t("Results · newest first") : title}</h2>}
      {record && destination && !editing && (
        <button
          type="button"
          className="history-original"
          aria-label={originalTitle}
          title={originalTitle}
          onClick={() => openOriginal(destination)}
        >
          <ArrowUpRight aria-hidden="true" />
          <span>{originalTitle}</span>
        </button>
      )}
      {page && !page.newer && !editing && <HistoryUpdates page={page} refresh={refresh} />}
      {record && (
        <button
          type="button"
          className="icon"
          title={t("Search history")}
          aria-label={t("Search history")}
          onClick={focusSearch}
        >
          <Search aria-hidden="true" />
        </button>
      )}
      {actions}
    </header>
  );
}
