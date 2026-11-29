import { AddIcon } from "@earendil-works/elanor-icons-react";
import { IconButton, SegmentedControl, Tabs } from "@earendil-works/elanor-react";
import type { BoardViewPayload, ProjectId, WorkerId } from "@eevee/protocol";
import { useEffect, useMemo, useState } from "react";
import { useI18n } from "../lib/i18n.ts";
import type { VisualStage } from "../lib/transcript.ts";
import { EvTooltip } from "./EvTooltip.tsx";
import { TasksList } from "./rail/TasksList.tsx";
import { TicketsList } from "./rail/TicketsList.tsx";

export function RightRail({
  projectId,
  board,
  activeWorkerId,
  onOpenWorker,
}: {
  readonly projectId: ProjectId;
  readonly board: BoardViewPayload | undefined;
  readonly activeWorkerId: WorkerId | undefined;
  readonly onOpenWorker: (workerId: WorkerId) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<"tickets" | "tasks">("tickets");
  const [scope, setScope] = useState<"all" | "worker">("all");
  const [creatingDraft, setCreatingDraft] = useState(false);

  useEffect(() => {
    if (!activeWorkerId) setScope("all");
  }, [activeWorkerId]);

  useEffect(() => {
    void projectId;
    setCreatingDraft(false);
  }, [projectId]);

  const workers = board?.workers ?? [];
  const tickets = board?.tickets ?? [];
  const workerById = useMemo(() => new Map(workers.map((w) => [w.id, w])), [workers]);

  const filterWorkerId = scope === "worker" && activeWorkerId ? activeWorkerId : undefined;

  const runningTasksCount = workers.reduce((sum, w) => sum + w.activeTaskCount, 0);
  const allOpenTickets = useMemo(
    () => tickets.filter((ticket) => ticket.status === "open"),
    [tickets],
  );
  const openTicketsStage: VisualStage | undefined = useMemo(() => {
    if (allOpenTickets.length === 0) return undefined;
    const anyWorking = allOpenTickets.some(
      (ticket) =>
        ticket.workerId !== undefined && workerById.get(ticket.workerId)?.status === "running",
    );
    return anyWorking ? "working" : "queued";
  }, [allOpenTickets, workerById]);

  return (
    <section className="ev-rail-section">
      <div className="ev-rail-head">
        <Tabs.Root
          className="ev-header-tabs-root"
          value={tab}
          onValueChange={(next) => {
            if (next === "tickets" || next === "tasks") setTab(next);
          }}
        >
          <Tabs.List className="ev-header-tabs">
            <Tabs.Tab value="tickets" className="ev-header-tab">
              <span>{t("rail.tab.tickets")}</span>
              {openTicketsStage && <span className="ev-dot" data-stage={openTicketsStage} />}
            </Tabs.Tab>
            <Tabs.Tab value="tasks" className="ev-header-tab">
              <span>{t("rail.tab.tasks")}</span>
              {runningTasksCount > 0 && <span className="ev-dot" data-stage="working" />}
            </Tabs.Tab>
            <Tabs.Indicator className="ev-header-tabs-indicator" />
          </Tabs.List>
        </Tabs.Root>

        <span className="ev-flex-1" />

        {tab === "tickets" && (
          <EvTooltip content={t("rail.tickets.newDraft")} side="bottom">
            <IconButton
              aria-label={t("rail.tickets.newDraft")}
              onClick={() => {
                if (scope === "worker") setScope("all");
                setCreatingDraft(true);
              }}
            >
              <AddIcon width={16} height={16} />
            </IconButton>
          </EvTooltip>
        )}
      </div>

      {activeWorkerId && (
        <div className="ev-rail-scope-bar">
          <SegmentedControl.Root
            className="ev-rail-scope-control"
            density="compact"
            value={[scope]}
            onValueChange={(vals) => {
              const v = vals[0];
              if (v === "all" || v === "worker") setScope(v);
            }}
          >
            <SegmentedControl.Item value="all">{t("rail.scope.all")}</SegmentedControl.Item>
            <SegmentedControl.Item value="worker">{activeWorkerId}</SegmentedControl.Item>
          </SegmentedControl.Root>
        </div>
      )}

      <div className="ev-rail-scroll">
        {tab === "tasks" ? (
          <TasksList
            projectId={projectId}
            workers={workers}
            filterWorkerId={filterWorkerId}
            activeWorkerId={activeWorkerId}
            onOpenWorker={onOpenWorker}
          />
        ) : (
          <TicketsList
            projectId={projectId}
            tickets={tickets}
            workers={workers}
            filterWorkerId={filterWorkerId}
            activeWorkerId={activeWorkerId}
            creatingDraft={creatingDraft}
            onCloseCreateDraft={() => setCreatingDraft(false)}
            onOpenWorker={onOpenWorker}
          />
        )}
      </div>
    </section>
  );
}
