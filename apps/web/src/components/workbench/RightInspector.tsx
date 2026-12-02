import {
  ArrowBackIcon,
  CloseIcon,
  OpenInNewIcon,
  PauseIcon,
  PlayArrowIcon,
  RefreshIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton } from "@earendil-works/elanor-react";
import {
  availableTicketActions,
  type InboxItem,
  type ProjectId,
  type TicketId,
  type TicketView,
} from "@eevee/protocol";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { isTaskActive } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useMascot } from "../../lib/mascot.ts";
import { showToast } from "../../lib/toasts.ts";
import { type InspectorTab, ticketVisualStage } from "../../lib/workbench-state.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { TicketAvatar } from "../MascotAvatar.tsx";
import { QuestionInboxCard, ReviewOrFailureInboxCard } from "./InboxItemCards.tsx";
import { ProjectInspectorOverview } from "./ProjectInspectorOverview.tsx";
import { TicketSpecEditor } from "./TicketSpecEditor.tsx";
import { TicketTasksPanel } from "./TicketTasksPanel.tsx";

export function RightInspector({
  projectId,
  tickets,
  inbox,
  inspectedTicketId,
  activeStageTicketId,
  tab,
  onTabChange,
  onSelectInspectedTicket,
  onBackToOverview,
  onOpenTicketInStage,
  onInboxUpdated,
  onTicketUpdated,
  onRequestRefresh,
  onClose,
}: {
  readonly projectId: ProjectId;
  readonly tickets: readonly TicketView[];
  readonly inbox: readonly InboxItem[];
  readonly inspectedTicketId: TicketId | null;
  readonly activeStageTicketId: TicketId | undefined;
  readonly tab: InspectorTab;
  readonly onTabChange: (tab: InspectorTab) => void;
  readonly onSelectInspectedTicket: (ticketId: TicketId) => void;
  readonly onBackToOverview: () => void;
  readonly onOpenTicketInStage: (ticketId: TicketId) => void;
  readonly onInboxUpdated: (updated: InboxItem) => void;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onRequestRefresh: () => Promise<void>;
  readonly onClose: () => void;
}) {
  const { t } = useI18n();
  const { mascot } = useMascot();
  const [actionBusy, setActionBusy] = useState(false);

  const ticketView = useMemo(
    () =>
      inspectedTicketId ? tickets.find((item) => item.ticket.id === inspectedTicketId) : undefined,
    [tickets, inspectedTicketId],
  );

  const ticketPendingInbox = useMemo(() => {
    if (!ticketView) return [];
    return inbox
      .filter((item) => item.status === "pending" && item.ticketId === ticketView.ticket.id)
      .sort((a, b) => b.createdAt - a.createdAt);
  }, [inbox, ticketView]);

  useEffect(() => {
    if (tab === "inbox" && ticketPendingInbox.length === 0) {
      onTabChange("spec");
    }
  }, [tab, ticketPendingInbox.length, onTabChange]);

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
      <ProjectInspectorOverview
        projectId={projectId}
        tickets={tickets}
        onSelectInspectedTicket={onSelectInspectedTicket}
        onOpenTicketInStage={onOpenTicketInStage}
        onClose={onClose}
      />
    );
  }

  const actions = availableTicketActions(ticketView);
  const taskCount = ticketView.tasks.length;
  const hasRunningTask = ticketView.tasks.some((task) => isTaskActive(task.status));
  const isDifferentFromStage = activeStageTicketId !== ticketView.ticket.id;
  const effectiveTab: InspectorTab =
    tab === "inbox" && ticketPendingInbox.length === 0 ? "spec" : tab;

  return (
    <div className="ev-inspector-inner">
      <header className="ev-inspector-header">
        <div className="ev-inspector-tabs" role="tablist" aria-label={t("inspector.title")}>
          {isDifferentFromStage && (
            <EvTooltip content={t("inspector.backToOverview")} side="bottom">
              <IconButton
                aria-label={t("inspector.backToOverview")}
                className="ev-inspector-back-btn"
                onClick={onBackToOverview}
              >
                <ArrowBackIcon width={15} height={15} />
              </IconButton>
            </EvTooltip>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "spec"}
            className="ev-inspector-tab"
            data-active={effectiveTab === "spec" || undefined}
            onClick={() => onTabChange("spec")}
          >
            {t("inspector.tab.spec")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "tasks"}
            className="ev-inspector-tab"
            data-active={effectiveTab === "tasks" || undefined}
            onClick={() => onTabChange("tasks")}
          >
            {hasRunningTask && <span className="ev-dot" data-stage="working" />}
            <span>{t("inspector.tab.tasks")}</span>
            {taskCount > 0 && <span className="ev-inspector-tab-count ev-num">{taskCount}</span>}
          </button>
          {ticketPendingInbox.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "inbox"}
              className="ev-inspector-tab"
              data-active={effectiveTab === "inbox" || undefined}
              onClick={() => onTabChange("inbox")}
            >
              <span>{t("nav.inbox")}</span>
              <span className="ev-inspector-tab-pill ev-num" data-tone="warning">
                {ticketPendingInbox.length}
              </span>
            </button>
          )}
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

      <div
        className={`ev-inspector-scroll${effectiveTab === "tasks" ? " ev-inspector-scroll-fill" : ""}`}
      >
        {effectiveTab === "spec" ? (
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
              onInspectTicket={onSelectInspectedTicket}
              shortcutId={`inspector-spec-save:${ticketView.ticket.id}`}
            />
          </div>
        ) : effectiveTab === "inbox" ? (
          <div className="ev-inspector-inbox-list">
            {ticketPendingInbox.map((item) =>
              item.payload.kind === "question" ? (
                <QuestionInboxCard
                  key={item.id}
                  projectId={projectId}
                  item={item as InboxItem & { readonly payload: { readonly kind: "question" } }}
                  ticketView={ticketView}
                  compact
                  onInboxUpdated={onInboxUpdated}
                  onInspectTicket={onSelectInspectedTicket}
                />
              ) : (
                <ReviewOrFailureInboxCard
                  key={item.id}
                  projectId={projectId}
                  item={
                    item as InboxItem & {
                      readonly payload: { readonly kind: "review" } | { readonly kind: "failure" };
                    }
                  }
                  ticketView={ticketView}
                  compact
                  onInboxUpdated={onInboxUpdated}
                  onTicketUpdated={onTicketUpdated}
                  onInspectTicket={onSelectInspectedTicket}
                />
              ),
            )}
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
