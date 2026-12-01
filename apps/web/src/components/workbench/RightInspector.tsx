import {
  CancelIcon,
  CheckCircleIcon,
  CloseIcon,
  ForkRightIcon,
  OpenInNewIcon,
  PauseIcon,
  PlayArrowIcon,
  RefreshIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton, SegmentedControl } from "@earendil-works/elanor-react";
import {
  availableTicketActions,
  type ProjectId,
  type TicketId,
  type TicketView,
} from "@eevee/protocol";
import { useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { ticketDisplayStatusLabel } from "../../lib/format.ts";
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
  onForked,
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
  readonly onForked: (forked: TicketView) => void;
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

  const runQuickAction = async (action: "pause" | "retry" | "accept" | "cancel" | "fork") => {
    if (!ticketView || actionBusy) return;
    setActionBusy(true);
    try {
      const tid = ticketView.ticket.id;
      if (action === "pause") {
        const res = await api.pauseTicket(projectId, tid);
        onTicketUpdated(res.ticket);
      } else if (action === "retry") {
        const res = await api.retryTicket(projectId, tid);
        onTicketUpdated(res.ticket);
      } else if (action === "accept") {
        const res = await api.acceptTicket(projectId, tid);
        onTicketUpdated(res.ticket);
        showToast(t("ticket.acceptedToast", { ticketId: tid }));
      } else if (action === "cancel") {
        const res = await api.cancelTicket(projectId, tid);
        onTicketUpdated(res.ticket);
        showToast(t("ticket.cancelledToast", { ticketId: tid }));
      } else if (action === "fork") {
        const res = await api.forkTicket(projectId, tid);
        showToast(t("ticket.forkedToast", { ticketId: res.ticket.ticket.id }));
        onForked(res.ticket);
      }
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
          <span className="ev-page-title">{t("inspector.title")}</span>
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
            <div className="ev-empty-box">{t("inspector.noTicketSelected")}</div>
          ) : (
            <div className="ev-inspector-picker">
              <p className="ev-inline-hint">{t("inspector.pickTicketHint")}</p>
              {sortedTickets.map((item) => (
                <button
                  key={item.ticket.id}
                  type="button"
                  className="ev-inspector-pick-row"
                  onClick={() => onSelectInspectedTicket(item.ticket.id)}
                >
                  <span className="ev-dot" data-stage={ticketVisualStage(item)} />
                  <TicketAvatar ticketId={item.ticket.id} mascot={mascot} size={15} />
                  <span className="ev-truncate ev-flex-1">{item.ticket.title}</span>
                  <span className="ev-chip-id">{item.ticket.id}</span>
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
        <div className="ev-inspector-title-row">
          <TicketAvatar ticketId={ticketView.ticket.id} mascot={mascot} size={17} />
          <span className="ev-chip-id">{ticketView.ticket.id}</span>
          <span className="eevee-badge">{ticketDisplayStatusLabel(ticketView.displayStatus)}</span>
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

      <div className="ev-inspector-subbar">
        <SegmentedControl.Root
          density="compact"
          value={[tab]}
          onValueChange={(vals) => {
            const next = vals[0];
            if (next === "spec" || next === "tasks") onTabChange(next);
          }}
        >
          <SegmentedControl.Item value="spec">{t("inspector.tab.spec")}</SegmentedControl.Item>
          <SegmentedControl.Item value="tasks">
            {taskCount > 0
              ? t("inspector.tab.tasksCount", { count: taskCount })
              : t("inspector.tab.tasks")}
          </SegmentedControl.Item>
        </SegmentedControl.Root>
      </div>

      <div className="ev-inspector-scroll">
        {tab === "spec" ? (
          <div className="ev-inspector-spec-wrap">
            <div className="ev-inspector-quick-actions">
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
              {actions.includes("accept") && (
                <Button
                  hierarchy="primary"
                  density="compact"
                  iconStart={<CheckCircleIcon width={14} height={14} />}
                  disabled={actionBusy}
                  onClick={() => void runQuickAction("accept")}
                >
                  {t("ticket.action.accept")}
                </Button>
              )}
              {actions.includes("cancel") && (
                <Button
                  hierarchy="tertiary"
                  semantic="negative"
                  density="compact"
                  iconStart={<CancelIcon width={14} height={14} />}
                  disabled={actionBusy}
                  onClick={() => void runQuickAction("cancel")}
                >
                  {t("ticket.action.cancel")}
                </Button>
              )}
              {actions.includes("fork") && (
                <Button
                  hierarchy="secondary"
                  density="compact"
                  iconStart={<ForkRightIcon width={14} height={14} />}
                  disabled={actionBusy}
                  onClick={() => void runQuickAction("fork")}
                >
                  {t("ticket.action.fork")}
                </Button>
              )}
            </div>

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
