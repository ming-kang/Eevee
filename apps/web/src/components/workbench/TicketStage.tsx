import {
  CancelIcon,
  CheckCircleIcon,
  ChecklistIcon,
  ForkRightIcon,
  InboxIcon,
  PauseIcon,
  RefreshIcon,
  TerminalIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, Field, Input, Menu } from "@earendil-works/elanor-react";
import {
  availableTicketActions,
  type MessageAttachment,
  type ModelChoice,
  type TicketId,
  type TicketView,
} from "@eevee/protocol";
import { useCallback, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { ticketActivityLabel, ticketDisplayStatusLabel } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useMascot } from "../../lib/mascot.ts";
import { showToast } from "../../lib/toasts.ts";
import type { ConversationTarget } from "../../lib/useConversationStream.ts";
import { ticketVisualStage } from "../../lib/workbench-state.ts";
import { Composer } from "../Composer.tsx";
import { ConfirmModal } from "../ConfirmModal.tsx";
import { EvTooltip } from "../EvTooltip.tsx";
import { InlineRename } from "../InlineRename.tsx";
import { TicketAvatar } from "../MascotAvatar.tsx";
import {
  buildSendTicketMessageRequest,
  ConversationStageShell,
  useConversationStageController,
} from "./ConversationStage.tsx";
import { DraftTicketView } from "./DraftTicketView.tsx";
import { useWorkbench } from "./WorkbenchContext.tsx";

function displayStatusTone(
  status: TicketView["displayStatus"],
): "positive" | "warning" | "negative" | "info" | "muted" {
  switch (status) {
    case "needs_you":
      return "warning";
    case "active":
      return "info";
    case "done":
      return "positive";
    case "cancelled":
    case "draft":
      return "muted";
  }
}

function TicketExecutionView({ ticketView }: { readonly ticketView: TicketView }) {
  const { t } = useI18n();
  const { mascot } = useMascot();
  const {
    project,
    projectState,
    inspector,
    inspectTicket,
    focusInspector,
    applyTicketView,
    refreshProjectState,
    forkTicket,
    selectSection,
  } = useWorkbench();

  const { ticket } = ticketView;
  const actions = availableTicketActions(ticketView);
  const canSend = actions.includes("send");
  const canPause = actions.includes("pause");
  const canRetry = actions.includes("retry");
  const canAccept = actions.includes("accept");
  const canCancel = actions.includes("cancel");
  const canFork = actions.includes("fork");
  const isOpen = ticket.status === "open";

  const [closeMode, setCloseMode] = useState<"accept" | "cancel" | null>(null);
  const [closeNote, setCloseNote] = useState("");
  const [closeError, setCloseError] = useState<string | undefined>(undefined);

  const target = useMemo<ConversationTarget>(
    () => ({ kind: "ticket", projectId: project.id, ticketId: ticket.id }),
    [project.id, ticket.id],
  );

  const onPause = useCallback(async () => {
    const res = await api.pauseTicket(project.id, ticket.id);
    applyTicketView(res.ticket);
  }, [project.id, ticket.id, applyTicketView]);

  const onRetry = useCallback(async () => {
    const res = await api.retryTicket(project.id, ticket.id);
    applyTicketView(res.ticket);
  }, [project.id, ticket.id, applyTicketView]);

  const onCompact = useCallback(
    async (instructions?: string) => {
      await api.compactTicket(project.id, ticket.id, instructions ? { instructions } : undefined);
    },
    [project.id, ticket.id],
  );

  const controller = useConversationStageController({
    shortcutId: `ticket-stage:${ticket.id}`,
    target,
    canDoubleEscPause: canPause,
    doubleEscBlocked: closeMode !== null,
    onPause,
    onRetry,
    onCompact,
    exportTitle: `${ticket.id} — ${ticket.title}`,
    exportFilename: `${ticket.id}.md`,
  });

  const isRunning = ticketView.activity === "running" || controller.conv.live.busy;
  const runFailure = ticketView.runFailure ?? controller.conv.runFailure;

  const handleSend = useCallback(
    async (
      text: string,
      attachments?: readonly MessageAttachment[],
      modelOverride?: ModelChoice,
    ) => {
      const res = await api.sendTicketMessage(
        project.id,
        ticket.id,
        buildSendTicketMessageRequest(text, attachments, modelOverride),
      );
      applyTicketView(res.ticket);
    },
    [project.id, ticket.id, applyTicketView],
  );

  const handleFork = useCallback(
    () =>
      controller.runBusyAction(async () => {
        const res = await api.forkTicket(project.id, ticket.id);
        showToast(t("ticket.forkedToast", { ticketId: res.ticket.ticket.id }));
        forkTicket(res.ticket);
      }),
    [controller, project.id, ticket.id, forkTicket, t],
  );

  const openCloseModal = (mode: "accept" | "cancel") => {
    setCloseNote("");
    setCloseError(undefined);
    setCloseMode(mode);
  };

  const handleConfirmClose = async () => {
    if (!closeMode) return;
    setCloseError(undefined);
    try {
      const note = closeNote.trim();
      const input = note ? { note } : undefined;
      const res =
        closeMode === "accept"
          ? await api.acceptTicket(project.id, ticket.id, input)
          : await api.cancelTicket(project.id, ticket.id, input);
      applyTicketView(res.ticket);
      showToast(
        closeMode === "accept"
          ? t("ticket.acceptedToast", { ticketId: ticket.id })
          : t("ticket.cancelledToast", { ticketId: ticket.id }),
      );
      setCloseMode(null);
      setCloseNote("");
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRenameTitle = useCallback(
    async (nextTitle: string): Promise<boolean> => {
      try {
        const res = await api.editTicket(project.id, ticket.id, {
          expectedRevision: ticket.revision,
          title: nextTitle,
        });
        applyTicketView(res.ticket);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "danger");
        void refreshProjectState();
        return false;
      }
    },
    [refreshProjectState, applyTicketView, project.id, ticket.id, ticket.revision],
  );

  const modelChoice = ticket.execution?.model ?? controller.conv.agent.model;
  const modelLabel =
    controller.conv.agent.modelLabel ??
    (ticket.execution?.model
      ? `${ticket.execution.model.provider}/${ticket.execution.model.modelId}`
      : undefined);

  const statusTooltip =
    ticketView.activity && isOpen
      ? `${ticketDisplayStatusLabel(ticketView.displayStatus)} · ${ticketActivityLabel(ticketView.activity)}`
      : ticketDisplayStatusLabel(ticketView.displayStatus);

  const todoTotal = ticket.todos.length;
  const todoDone = ticket.todos.filter((item) => item.status === "completed").length;
  const todoComplete = todoTotal > 0 && todoDone === todoTotal;

  const primaryAction = canPause
    ? "pause"
    : canRetry
      ? "retry"
      : canAccept
        ? "accept"
        : canFork
          ? "fork"
          : null;

  return (
    <ConversationStageShell
      headerLead={
        <>
          <TicketAvatar ticketId={ticket.id} mascot={mascot} size={18} />
          <InlineRename
            value={ticket.title}
            disabled={!isOpen}
            ariaLabel={t("ticket.field.title")}
            editHint={t("ticket.renameHint")}
            onSave={handleRenameTitle}
          />
          <EvTooltip content={statusTooltip} side="bottom">
            <span className="ev-dot" data-stage={ticketVisualStage(ticketView)} />
          </EvTooltip>
          <span className="ev-stage-id ev-mono">{ticket.id}</span>
        </>
      }
      headerActions={
        <>
          {todoTotal > 0 && (
            <EvTooltip content={t("ticket.header.openSpecTodos")} side="bottom">
              <button
                type="button"
                className="ev-stage-link-pill"
                data-complete={todoComplete || undefined}
                onClick={() => inspectTicket(ticket.id, "spec")}
              >
                <ChecklistIcon width={13} height={13} aria-hidden="true" />
                <span className="ev-num">
                  {todoDone}/{todoTotal}
                </span>
              </button>
            </EvTooltip>
          )}
          {ticketView.activeTaskCount > 0 && (
            <EvTooltip content={t("ticket.header.openActiveTasks")} side="bottom">
              <button
                type="button"
                className="ev-stage-link-pill"
                data-tone="info"
                onClick={() => inspectTicket(ticket.id, "tasks")}
              >
                <span className="ev-dot" data-stage="working" />
                <TerminalIcon width={13} height={13} aria-hidden="true" />
                <span className="ev-num">{ticketView.activeTaskCount}</span>
              </button>
            </EvTooltip>
          )}
          {primaryAction === "pause" && (
            <Button
              hierarchy="secondary"
              density="compact"
              iconStart={<PauseIcon width={14} height={14} />}
              disabled={controller.actionBusy}
              onClick={() => void controller.handlePause()}
            >
              {t("ticket.action.pause")}
            </Button>
          )}
          {primaryAction === "retry" && (
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<RefreshIcon width={14} height={14} />}
              disabled={controller.actionBusy}
              onClick={() => void controller.handleRetry()}
            >
              {t("ticket.action.retry")}
            </Button>
          )}
          {primaryAction === "accept" && (
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<CheckCircleIcon width={14} height={14} />}
              disabled={controller.actionBusy}
              onClick={() => openCloseModal("accept")}
            >
              {t("ticket.action.accept")}
            </Button>
          )}
          {primaryAction === "fork" && (
            <Button
              hierarchy="secondary"
              density="compact"
              iconStart={<ForkRightIcon width={14} height={14} />}
              disabled={controller.actionBusy}
              onClick={() => void handleFork()}
            >
              {t("ticket.action.fork")}
            </Button>
          )}
        </>
      }
      inspectorOpen={inspector.open}
      onToggleInspector={() => focusInspector(ticket.id)}
      showCompactAction={isOpen}
      moreMenuBefore={
        <>
          {canAccept && primaryAction !== "accept" && (
            <Menu.Item
              className="ev-dropdown-item"
              disabled={controller.actionBusy}
              onClick={() => openCloseModal("accept")}
            >
              <CheckCircleIcon width={15} height={15} />
              <span>{t("ticket.action.accept")}</span>
            </Menu.Item>
          )}
          {canFork && primaryAction !== "fork" && (
            <Menu.Item
              className="ev-dropdown-item"
              disabled={controller.actionBusy}
              onClick={() => void handleFork()}
            >
              <ForkRightIcon width={15} height={15} />
              <span>{t("ticket.action.fork")}</span>
            </Menu.Item>
          )}
        </>
      }
      moreMenuAfter={
        canCancel ? (
          <>
            <Menu.Separator />
            <Menu.Item
              className="ev-dropdown-item ev-menu-danger"
              disabled={controller.actionBusy}
              onClick={() => openCloseModal("cancel")}
            >
              <CancelIcon width={15} height={15} />
              <span>{t("ticket.action.cancel")}</span>
            </Menu.Item>
          </>
        ) : undefined
      }
      banners={
        ticketView.pendingInboxCount > 0 ? (
          <div className="ev-compact-banner" data-tone="warning" role="status">
            <InboxIcon width={14} height={14} className="ev-compact-banner-icon" />
            <span className="ev-compact-banner-text">
              {t("ticket.needsInboxBanner", { count: ticketView.pendingInboxCount })}
            </span>
            <div className="ev-compact-banner-actions">
              <Button
                hierarchy="primary"
                density="compact"
                onClick={() => inspectTicket(ticket.id, "inbox")}
              >
                {t("ticket.handleInInspector")}
              </Button>
              <Button
                hierarchy="tertiary"
                density="compact"
                onClick={() => selectSection({ kind: "inbox" })}
              >
                {t("ticket.openInbox")}
              </Button>
            </div>
          </div>
        ) : undefined
      }
      controller={controller}
      target={target}
      showFailureBanner={!isRunning}
      failure={runFailure}
      canRetryFailure={canRetry}
      retryLabel={t("ticket.action.retry")}
      onInspectTicket={inspectTicket}
      onOpenTasks={() => inspectTicket(ticket.id, "tasks")}
      needsAttention={ticketView.pendingInboxCount > 0}
      footer={
        canSend ? (
          <Composer
            draftKey={`ticket:${project.id}:${ticket.id}`}
            projectId={project.id}
            tickets={projectState?.tickets}
            mode="ticket"
            busy={isRunning}
            canRetry={canRetry}
            modelChoice={modelChoice}
            modelLabel={modelLabel}
            queuedInputs={controller.conv.queuedInputs}
            contextUsage={controller.conv.contextUsage}
            usage={controller.conv.usage}
            onSend={handleSend}
            onPause={canPause ? controller.handlePause : undefined}
            onRetry={canRetry ? controller.handleRetry : undefined}
            onCompact={isOpen ? controller.handleCompact : undefined}
          />
        ) : (
          <div className="ev-ticket-closed-bar">
            <span className="eevee-badge" data-tone={displayStatusTone(ticketView.displayStatus)}>
              {ticketDisplayStatusLabel(ticketView.displayStatus)}
            </span>
            {ticket.note && <span className="ev-truncate ev-inline-muted">{ticket.note}</span>}
            {canFork && (
              <Button
                hierarchy="secondary"
                density="compact"
                iconStart={<ForkRightIcon width={14} height={14} />}
                className="ev-push-end"
                disabled={controller.actionBusy}
                onClick={() => void handleFork()}
              >
                {t("ticket.action.fork")}
              </Button>
            )}
          </div>
        )
      }
      modals={
        <ConfirmModal
          open={closeMode !== null}
          onOpenChange={(next) => {
            if (!next) setCloseMode(null);
          }}
          title={
            closeMode === "accept"
              ? t("ticket.acceptConfirmTitle", { title: ticket.title })
              : t("ticket.cancelConfirmTitle", { title: ticket.title })
          }
          description={
            <Field.Root>
              <Field.Label>{t("ticket.closeNoteLabel")}</Field.Label>
              <Input
                type="text"
                value={closeNote}
                onValueChange={setCloseNote}
                placeholder={t("common.optional")}
              />
            </Field.Root>
          }
          confirmLabel={
            closeMode === "accept" ? t("ticket.action.accept") : t("ticket.action.cancel")
          }
          tone={closeMode === "cancel" ? "danger" : "primary"}
          pending={controller.actionBusy}
          error={closeError}
          onConfirm={() => controller.runBusyAction(handleConfirmClose)}
        />
      }
    />
  );
}

export function TicketStage({ ticketId }: { readonly ticketId: TicketId }) {
  const { t } = useI18n();
  const { projectState, loadingProjectState, selectSection } = useWorkbench();
  const ticketView = useMemo(
    () => projectState?.tickets.find((item) => item.ticket.id === ticketId),
    [projectState, ticketId],
  );

  if (!ticketView) {
    return (
      <section className="ev-page">
        <div className="ev-stage-empty">
          <p className="ev-inline-muted">
            {loadingProjectState ? t("common.loading") : t("ticket.notFound")}
          </p>
          {!loadingProjectState && (
            <Button
              hierarchy="secondary"
              density="compact"
              onClick={() => selectSection({ kind: "router" })}
            >
              {t("chat.backToRouter")}
            </Button>
          )}
        </div>
      </section>
    );
  }

  if (ticketView.ticket.status === "draft") {
    return <DraftTicketView ticketView={ticketView} />;
  }

  return <TicketExecutionView ticketView={ticketView} />;
}
