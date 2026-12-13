import type { MemoryOverviewResponse, MemoryUpdatedFrame } from "@eevee/protocol";
import { Trees } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import type { LocaleKey } from "../i18n-core.ts";
import { formatTokens, formatUsageCost } from "../ticket-usage-core.ts";
import { Empty, ErrorLine } from "../ui.tsx";
import { EMPTY_SEARCH, memoryNotice } from "./core.ts";
import { LeafDetail, SearchPane, type SearchState } from "./detail.tsx";
import { LastView, ZoomNodes } from "./tree.tsx";

type Tab = "timeline" | "search" | "view";

const TABS: readonly (readonly [Tab, LocaleKey])[] = [
  ["timeline", "Timeline"],
  ["search", "Search"],
  ["view", "Last compaction"],
];

function StatusBar({ overview }: { overview: MemoryOverviewResponse | undefined }) {
  const { t } = useI18n();
  if (overview === undefined) return null;
  const { status, usage } = overview;
  const notice = memoryNotice(status);
  return (
    <div className="memory-status" data-notice={notice}>
      <span>{t("{count} entries", { count: status.leafCount })}</span>
      <span>{t("{count} awaiting summary", { count: status.pending })}</span>
      {status.failed > 0 && <span>{t("{count} failed summaries", { count: status.failed })}</span>}
      <span>
        {t("Dreamer {tokens} tokens · {cost}", {
          tokens: formatTokens(usage.totalTokens),
          cost: formatUsageCost(usage.cost),
        })}
      </span>
      {notice === "rebuilding" && <p>{t("Rebuilding memory…")}</p>}
      {notice === "no-dreamer" && <p>{t("No Dreamer model: long entries stay pending.")}</p>}
      {notice === "failing" && status.lastError !== undefined && (
        <p>{t("Dreamer error: {message}", { message: status.lastError })}</p>
      )}
    </div>
  );
}

export function MemoryPanel({
  projectId,
  subscribeMemory,
  openTicket,
  start,
  end,
}: {
  projectId: string;
  subscribeMemory: (listener: (frame: MemoryUpdatedFrame) => void) => () => void;
  openTicket: (ticketId: string) => void;
  start?: ReactNode;
  end?: ReactNode;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<Tab>("timeline");
  const [overview, setOverview] = useState<MemoryOverviewResponse>();
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<number>();
  const [search, setSearch] = useState<SearchState>({
    form: EMPTY_SEARCH,
    hits: [],
    searched: false,
  });

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await api.getProjectMemoryOverview(projectId, signal);
        if (signal?.aborted) return;
        setOverview(next);
        setVersion((value) => value + 1);
        setError("");
      } catch (cause) {
        if (!signal?.aborted) setError(errorMessage(cause));
      }
    },
    [projectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    let dirty = false;

    const refresh = () => {
      if (controller.signal.aborted) return;
      if (inFlight) {
        dirty = true;
        return;
      }
      inFlight = true;
      dirty = false;
      void load(controller.signal).finally(() => {
        inFlight = false;
        if (dirty && !controller.signal.aborted) refresh();
      });
    };

    refresh();
    const stop = subscribeMemory(refresh);
    return () => {
      stop();
      controller.abort();
    };
  }, [load, subscribeMemory]);

  const nodes = overview?.nodes ?? [];
  return (
    <section className="pane" aria-label={t("Memory")}>
      <header className="bar">
        <div className="header-lead">
          {start}
          <h1>
            <Trees /> {t("Memory")}
          </h1>
        </div>
        <fieldset className="segments" aria-label={t("Memory")}>
          {TABS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="tab"
              aria-pressed={tab === value}
              onClick={() => setTab(value)}
            >
              {t(label)}
            </button>
          ))}
        </fieldset>
        {end}
      </header>
      <ErrorLine message={error} />
      <StatusBar overview={overview} />
      <div className="memory-columns" data-focus={selected === undefined ? "list" : "detail"}>
        <div className="memory-list scroll">
          {tab === "timeline" &&
            (overview !== undefined && nodes.length === 0 ? (
              <Empty>{t("No memory yet.")}</Empty>
            ) : (
              <ZoomNodes
                projectId={projectId}
                nodes={nodes}
                version={version}
                selected={selected}
                openLeaf={setSelected}
              />
            ))}
          {tab === "search" && (
            <SearchPane
              projectId={projectId}
              state={search}
              setState={setSearch}
              selected={selected}
              openLeaf={setSelected}
            />
          )}
          {tab === "view" && (
            <LastView
              projectId={projectId}
              overview={overview}
              version={version}
              selected={selected}
              openLeaf={setSelected}
            />
          )}
        </div>
        <div className="memory-pane scroll">
          {selected === undefined ? (
            <Empty>{t("Select an entry to read it.")}</Empty>
          ) : (
            <LeafDetail
              key={`${projectId}:${selected}`}
              projectId={projectId}
              leafId={selected}
              openLeaf={setSelected}
              openTicket={openTicket}
              back={() => setSelected(undefined)}
            />
          )}
        </div>
      </div>
    </section>
  );
}
