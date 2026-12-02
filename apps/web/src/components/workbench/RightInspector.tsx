import {
  CloseIcon,
  OpenInNewIcon,
  PauseIcon,
  PlayArrowIcon,
  RefreshIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton } from "@earendil-works/elanor-react";
import {
  availableTicketActions,
  type ProjectId,
  type TicketId,
  type TicketView,
} from "@eevee/protocol";
import { useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useMascot } from "../../lib/mascot.ts";
import { showToast } from "../../lib/toasts.ts";
import {
  type InspectorTab,
  sortTicketsByPriority,
  ticketVisualStage,
} from "../../lib/workbench-state.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { TicketAvatar } from "../MascotAvatar.tsx";
import { TicketSpecEditor } from "./TicketSpecEditor.tsx";
import { TicketTasksPanel } from "./TicketTasksPanel.tsx";

export function RightInspector({
  projectId,
  tickets,
  inspectedTicketId,
  activeStageTicketId,
  tab,
  onTabChange,
  onSelectInspectedTicket,
  onOpenTicketInStage,
  onTicketUpdated,
  onRequestRefresh,
  onClose,
}: {
  readonly projectId: ProjectId;
  readonly tickets: readonly TicketView[];
  readonly inspectedTicketId: TicketId | null;
  readonly activeStageTicketId: TicketId | undefined;
  readonly tab: InspectorTab;
  readonly onTabChange: (tab: InspectorTab) => void;
  readonly onSelectInspectedTicket: (ticketId: TicketId) => void;
  readonly onOpenTicketInStage: (ticketId: TicketId) => void;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onRequestRefresh: () => Promise<void>;
  readonly onClose: () => void;
}) {
  const { t } = useI18n();
  const { mascot } = useMascot();
  const [actionBusy, setActionBusy] = useState(false);

  const sortedTickets = useMemo(() => sortTicketsByPriority(tickets), [tickets]);
  const ticketView = useMemo(
    () =>
      inspectedTicketId ? tickets.find((item) => item.ticket.id === inspectedTicketId) : undefined,
    [tickets, inspectedTicketId],
  );

  const runQuickAction = async (action: "pause" | "retry") => {
    if (!ticketView || actionBusy) return;
    setActionBusy(true);
    try {
      const tid = ticketView.ticket.id;
      const res =
        action === "pause"
          ? await api.pauseTicket(projectId, tid)
          : await api.retryTicket(projectId, tid);
      onTicketUpdated(res.ticket);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setActionBusy(false);
    }
  };

  if (!ticketView) {
    return (
      <div className="ev-inspector-inner">
        <header className="ev-inspector-header">
          <span className="ev-page-title">{t("nav.tickets")}</span>
          <div className="ev-stage-header-actions">
            <EvTooltip content={t("common.close")} side="bottom">
              <IconButton aria-label={t("common.close")} onClick={onClose}>
                <CloseIcon width={16} height={16} />
              </IconButton>
            </EvTooltip>
          </div>
        </header>
        <div className="ev-inspector-scroll">
          {sortedTickets.length === 0 ? (
            <div className="ev-inspector-empty">{t("inspector.noTicketSelected")}</div>
          ) : (
            <div className="ev-inspector-picker">
              {sortedTickets.map((item) => (
                <button
                  key={item.ticket.id}
                  type="button"
                  className="ev-inspector-pick-row"
                  onClick={() => onSelectInspectedTicket(item.ticket.id)}
                >
                  <span className="ev-dot" data-stage={ticketVisualStage(item)} />
                  <span className="ev-truncate ev-flex-1">{item.ticket.title}</span>
                  <span className="ev-stage-id ev-mono">{item.ticket.id}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const actions = availableTicketActions(ticketView);
  const taskCount = ticketView.tasks.length;
  const isDifferentFromStage = activeStageTicketId !== ticketView.ticket.id;

  return (
    <div className="ev-inspector-inner">
      <header className="ev-inspector-header">
        <div className="ev-inspector-tabs" role="tablist" aria-label={t("inspector.title")}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "spec"}
            className="ev-inspector-tab"
            data-active={tab === "spec" || undefined}
            onClick={() => onTabChange("spec")}
          >
            {t("inspector.tab.spec")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "tasks"}
            className="ev-inspector-tab"
            data-active={tab === "tasks" || undefined}
            onClick={() => onTabChange("tasks")}
          >
            <span>{t("inspector.tab.tasks")}</span>
            {taskCount > 0 && <span className="ev-inspector-tab-count ev-num">{taskCount}</span>}
          </button>
        </div>

        <div className="ev-stage-header-actions">
          {isDifferentFromStage && (
            <EvTooltip content={t("inspector.openInStage")} side="bottom">
              <IconButton
                aria-label={t("inspector.openInStage")}
                onClick={() => onOpenTicketInStage(ticketView.ticket.id)}
              >
                <OpenInNewIcon width={15} height={15} />
              </IconButton>
            </EvTooltip>
          )}
          <EvTooltip content={t("common.close")} side="bottom">
            <IconButton aria-label={t("common.close")} onClick={onClose}>
              <CloseIcon width={16} height={16} />
            </IconButton>
          </EvTooltip>
        </div>
      </header>

      <div className="ev-inspector-scroll">
        {tab === "spec" ? (
          <div className="ev-inspector-spec-wrap">
            {isDifferentFromStage && (
              <div className="ev-inspector-context">
                <TicketAvatar ticketId={ticketView.ticket.id} mascot={mascot} size={16} />
                <span className="ev-dot" data-stage={ticketVisualStage(ticketView)} />
                <span className="ev-stage-id ev-mono ev-truncate">{ticketView.ticket.id}</span>
                <div className="ev-push-end ev-inline-actions">
                  {actions.includes("start") && (
                    <Button
                      hierarchy="primary"
                      density="compact"
                      iconStart={<PlayArrowIcon width={14} height={14} />}
                      onClick={() => onOpenTicketInStage(ticketView.ticket.id)}
                    >
                      {t("ticket.start.openToStart")}
                    </Button>
                  )}
                  {actions.includes("pause") && (
                    <Button
                      hierarchy="secondary"
                      density="compact"
                      iconStart={<PauseIcon width={14} height={14} />}
                      disabled={actionBusy}
                      onClick={() => void runQuickAction("pause")}
                    >
                      {t("ticket.action.pause")}
                    </Button>
                  )}
                  {actions.includes("retry") && (
                    <Button
                      hierarchy="primary"
                      density="compact"
                      iconStart={<RefreshIcon width={14} height={14} />}
                      disabled={actionBusy}
                      onClick={() => void runQuickAction("retry")}
                    >
                      {t("ticket.action.retry")}
                    </Button>
                  )}
                </div>
              </div>
            )}

            <TicketSpecEditor
              projectId={projectId}
              ticketView={ticketView}
              compact
              onTicketUpdated={onTicketUpdated}
              onRequestRefresh={onRequestRefresh}
              shortcutId={`inspector-spec-save:${ticketView.ticket.id}`}
            />
          </div>
        ) : (
          <TicketTasksPanel
            projectId={projectId}
            ticketId={ticketView.ticket.id}
            stateTasks={ticketView.tasks}
          />
        )}
      </div>
    </div>
  );
}
