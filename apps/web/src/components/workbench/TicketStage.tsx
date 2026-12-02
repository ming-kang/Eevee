import {
  CancelIcon,
  CheckCircleIcon,
  ChecklistIcon,
  CompressIcon,
  DownloadIcon,
  ForkRightIcon,
  InboxIcon,
  MoreHorizIcon,
  PauseIcon,
  RefreshIcon,
  SearchIcon,
  TerminalIcon,
  ViewSidebarIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, Field, IconButton, Input, Menu } from "@earendil-works/elanor-react";
import {
  availableTicketActions,
  type MessageAttachment,
  type ModelChoice,
  type ProjectState,
  type ProjectSummary,
  type TicketId,
  type TicketView,
} from "@eevee/protocol";
import { useCallback, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { ticketActivityLabel, ticketDisplayStatusLabel } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useMascot } from "../../lib/mascot.ts";
import type { SettingsSection } from "../../lib/router.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import { modLabel } from "../../lib/shortcuts.ts";
import { showToast } from "../../lib/toasts.ts";
import {
  downloadTextFile,
  fetchAllConversationEntries,
  formatTranscriptMarkdown,
} from "../../lib/transcript-export.ts";
import {
  type ConversationTarget,
  conversationTargetKey,
  useConversationStream,
} from "../../lib/useConversationStream.ts";
import { type InspectorTab, ticketVisualStage } from "../../lib/workbench-state.ts";
import { Composer } from "../Composer.tsx";
import { ConfirmModal } from "../ConfirmModal.tsx";
import { EvTooltip } from "../EvTooltip.tsx";
import { InlineRename } from "../InlineRename.tsx";
import { TicketAvatar } from "../MascotAvatar.tsx";
import { TranscriptView } from "../TranscriptView.tsx";
import { DraftTicketView } from "./DraftTicketView.tsx";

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
      return "muted";
    case "draft":
      return "muted";
  }
}

function TicketExecutionView({
  project,
  projectState,
  ticketView,
  inspectorOpen,
  onInspectTicket,
  onFocusInspector,
  onTicketUpdated,
  onRequestRefresh,
  onForked,
  onOpenInbox,
}: {
  readonly project: ProjectSummary;
  readonly projectState: ProjectState | undefined;
  readonly ticketView: TicketView;
  readonly inspectorOpen: boolean;
  readonly onInspectTicket: (ticketId: TicketId, tab?: InspectorTab) => void;
  readonly onFocusInspector: (ticketId: TicketId) => void;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onRequestRefresh: () => Promise<void>;
  readonly onForked: (forked: TicketView) => void;
  readonly onOpenInbox: () => void;
}) {
  const { t } = useI18n();
  const { mascot } = useMascot();
  const { ticket } = ticketView;
  const actions = availableTicketActions(ticketView);

  const canSend = actions.includes("send");
  const canPause = actions.includes("pause");
  const canRetry = actions.includes("retry");
  const canAccept = actions.includes("accept");
  const canCancel = actions.includes("cancel");
  const canFork = actions.includes("fork");
  const isOpen = ticket.status === "open";

  const [findOpen, setFindOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [closeMode, setCloseMode] = useState<"accept" | "cancel" | null>(null);
  const [closeNote, setCloseNote] = useState("");
  const [closeError, setCloseError] = useState<string | undefined>(undefined);
  const lastEscRef = useRef(0);

  const target = useMemo<ConversationTarget>(
    () => ({ kind: "ticket", projectId: project.id, ticketId: ticket.id }),
    [project.id, ticket.id],
  );
  const conv = useConversationStream(target);

  const isRunning = ticketView.activity === "running" || conv.live.busy;
  const runFailure = ticketView.runFailure ?? conv.runFailure;

  const handleSend = useCallback(
    async (
      text: string,
      attachments?: readonly MessageAttachment[],
      modelOverride?: ModelChoice,
    ) => {
      const res = await api.sendTicketMessage(project.id, ticket.id, {
        ...(text.length > 0 ? { text } : {}),
        ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
        ...(modelOverride ? { model: modelOverride } : {}),
      } as Parameters<typeof api.sendTicketMessage>[2]);
      onTicketUpdated(res.ticket);
    },
    [project.id, ticket.id, onTicketUpdated],
  );

  const handlePause = useCallback(async () => {
    setActionBusy(true);
    try {
      const res = await api.pauseTicket(project.id, ticket.id);
      onTicketUpdated(res.ticket);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setActionBusy(false);
    }
  }, [project.id, ticket.id, onTicketUpdated]);

  const handleRetry = useCallback(async () => {
    setActionBusy(true);
    try {
      const res = await api.retryTicket(project.id, ticket.id);
      onTicketUpdated(res.ticket);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setActionBusy(false);
    }
  }, [project.id, ticket.id, onTicketUpdated]);

  const handleCompact = useCallback(
    async (instructions?: string) => {
      setActionBusy(true);
      try {
        await api.compactTicket(project.id, ticket.id, instructions ? { instructions } : undefined);
        showToast(t("chat.action.compacted"));
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "danger");
      } finally {
        setActionBusy(false);
      }
    },
    [project.id, ticket.id, t],
  );

  const handleFork = useCallback(async () => {
    setActionBusy(true);
    try {
      const res = await api.forkTicket(project.id, ticket.id);
      showToast(t("ticket.forkedToast", { ticketId: res.ticket.ticket.id }));
      onForked(res.ticket);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setActionBusy(false);
    }
  }, [project.id, ticket.id, onForked, t]);

  const handleConfirmClose = async () => {
    if (!closeMode) return;
    setActionBusy(true);
    setCloseError(undefined);
    try {
      const note = closeNote.trim();
      const input = note ? { note } : undefined;
      const res =
        closeMode === "accept"
          ? await api.acceptTicket(project.id, ticket.id, input)
          : await api.cancelTicket(project.id, ticket.id, input);
      onTicketUpdated(res.ticket);
      showToast(
        closeMode === "accept"
          ? t("ticket.acceptedToast", { ticketId: ticket.id })
          : t("ticket.cancelledToast", { ticketId: ticket.id }),
      );
      setCloseMode(null);
      setCloseNote("");
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusy(false);
    }
  };

  const handleRenameTitle = useCallback(
    async (nextTitle: string): Promise<boolean> => {
      try {
        const res = await api.editTicket(project.id, ticket.id, {
          expectedRevision: ticket.revision,
          title: nextTitle,
        });
        onTicketUpdated(res.ticket);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "danger");
        void onRequestRefresh();
        return false;
      }
    },
    [onRequestRefresh, onTicketUpdated, project.id, ticket.id, ticket.revision],
  );

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const all = await fetchAllConversationEntries(target);
      const md = formatTranscriptMarkdown(all, `${ticket.id} — ${ticket.title}`);
      downloadTextFile(`${ticket.id}.md`, md);
      showToast(t("chat.action.exported"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setExporting(false);
    }
  }, [exporting, target, ticket.id, ticket.title, t]);

  useShortcutLayer({
    id: `ticket-stage:${ticket.id}`,
    active: true,
    priority: SHORTCUT_PRIORITY.PAGE,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
        return true;
      }
      if (event.key === "Escape" && canPause && !findOpen && closeMode === null) {
        const now = Date.now();
        if (now - lastEscRef.current < 700) {
          lastEscRef.current = 0;
          event.preventDefault();
          void handlePause();
          return true;
        }
        lastEscRef.current = now;
      }
      return false;
    },
  });

  const modelChoice = ticket.execution?.model ?? conv.agent.model;
  const modelLabel =
    conv.agent.modelLabel ??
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
    <section className="ev-page">
      <header className="ev-stage-header">
        <div className="ev-stage-header-lead">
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
        </div>

        <div className="ev-stage-header-actions">
          {todoTotal > 0 && (
            <EvTooltip content={t("ticket.header.openSpecTodos")} side="bottom">
              <button
                type="button"
                className="ev-stage-link-pill"
                data-complete={todoComplete || undefined}
                onClick={() => onInspectTicket(ticket.id, "spec")}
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
                onClick={() => onInspectTicket(ticket.id, "tasks")}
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
              disabled={actionBusy}
              onClick={() => void handlePause()}
            >
              {t("ticket.action.pause")}
            </Button>
          )}
          {primaryAction === "retry" && (
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<RefreshIcon width={14} height={14} />}
              disabled={actionBusy}
              onClick={() => void handleRetry()}
            >
              {t("ticket.action.retry")}
            </Button>
          )}
          {primaryAction === "accept" && (
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<CheckCircleIcon width={14} height={14} />}
              disabled={actionBusy}
              onClick={() => {
                setCloseNote("");
                setCloseError(undefined);
                setCloseMode("accept");
              }}
            >
              {t("ticket.action.accept")}
            </Button>
          )}
          {primaryAction === "fork" && (
            <Button
              hierarchy="secondary"
              density="compact"
              iconStart={<ForkRightIcon width={14} height={14} />}
              disabled={actionBusy}
              onClick={() => void handleFork()}
            >
              {t("ticket.action.fork")}
            </Button>
          )}
          <EvTooltip
            content={t("project.findInChatTitle", { shortcut: `${modLabel()}F` })}
            side="bottom"
          >
            <IconButton
              aria-label={t("project.findInChat")}
              onClick={() => setFindOpen((prev) => !prev)}
            >
              <SearchIcon width={16} height={16} />
            </IconButton>
          </EvTooltip>
          <EvTooltip
            content={inspectorOpen ? t("app.collapseInspector") : t("app.expandInspector")}
            side="bottom"
          >
            <IconButton
              aria-label={inspectorOpen ? t("app.collapseInspector") : t("app.expandInspector")}
              aria-pressed={inspectorOpen}
              className={inspectorOpen ? "ev-icon-btn-active" : undefined}
              onClick={() => onFocusInspector(ticket.id)}
            >
              <ViewSidebarIcon width={17} height={17} />
            </IconButton>
          </EvTooltip>
          <Menu.Root>
            <Menu.Trigger
              render={
                <IconButton aria-label={t("nav.moreActions")}>
                  <MoreHorizIcon width={16} height={16} />
                </IconButton>
              }
            />
            <Menu.Portal>
              <Menu.Positioner align="end" sideOffset={4} className="ev-dropdown-positioner">
                <Menu.Popup className="ev-dropdown-popup">
                  {canAccept && primaryAction !== "accept" && (
                    <Menu.Item
                      className="ev-dropdown-item"
                      disabled={actionBusy}
                      onClick={() => {
                        setCloseNote("");
                        setCloseError(undefined);
                        setCloseMode("accept");
                      }}
                    >
                      <CheckCircleIcon width={15} height={15} />
                      <span>{t("ticket.action.accept")}</span>
                    </Menu.Item>
                  )}
                  {canFork && primaryAction !== "fork" && (
                    <Menu.Item
                      className="ev-dropdown-item"
                      disabled={actionBusy}
                      onClick={() => void handleFork()}
                    >
                      <ForkRightIcon width={15} height={15} />
                      <span>{t("ticket.action.fork")}</span>
                    </Menu.Item>
                  )}
                  {isOpen && (
                    <Menu.Item
                      className="ev-dropdown-item"
                      disabled={actionBusy}
                      onClick={() => void handleCompact()}
                    >
                      <CompressIcon width={15} height={15} />
                      <span>{t("chat.action.compact")}</span>
                    </Menu.Item>
                  )}
                  <Menu.Item
                    className="ev-dropdown-item"
                    disabled={exporting}
                    onClick={() => void handleExport()}
                  >
                    <DownloadIcon width={15} height={15} />
                    <span>{t("chat.action.exportMarkdown")}</span>
                  </Menu.Item>
                  {canCancel && (
                    <>
                      <Menu.Separator />
                      <Menu.Item
                        className="ev-dropdown-item ev-menu-danger"
                        disabled={actionBusy}
                        onClick={() => {
                          setCloseNote("");
                          setCloseError(undefined);
                          setCloseMode("cancel");
                        }}
                      >
                        <CancelIcon width={15} height={15} />
                        <span>{t("ticket.action.cancel")}</span>
                      </Menu.Item>
                    </>
                  )}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </header>

      {ticketView.pendingInboxCount > 0 && (
        <div className="ev-compact-banner" data-tone="warning" role="status">
          <InboxIcon width={14} height={14} className="ev-compact-banner-icon" />
          <span className="ev-compact-banner-text">
            {t("ticket.needsInboxBanner", { count: ticketView.pendingInboxCount })}
          </span>
          <div className="ev-compact-banner-actions">
            <Button
              hierarchy="primary"
              density="compact"
              onClick={() => onInspectTicket(ticket.id, "inbox")}
            >
              {t("ticket.handleInInspector")}
            </Button>
            <Button hierarchy="tertiary" density="compact" onClick={onOpenInbox}>
              {t("ticket.openInbox")}
            </Button>
          </div>
        </div>
      )}

      {conv.error && (
        <div className="ev-page-banner">
          <div className="ev-error-banner">{t("chat.streamError", { error: conv.error })}</div>
        </div>
      )}

      {runFailure && !isRunning && (
        <div className="ev-page-banner">
          <div className="ev-error-banner ev-error-row">
            <span className="ev-flex-1">
              {t("transcript.runInterrupted", { reason: runFailure.reason })}
              {runFailure.detail ? `: ${runFailure.detail}` : ""}
            </span>
            {canRetry && (
              <Button
                hierarchy="secondary"
                density="compact"
                iconStart={<RefreshIcon width={14} height={14} />}
                disabled={actionBusy}
                onClick={() => void handleRetry()}
              >
                {t("ticket.action.retry")}
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="ev-chat-shell">
        <TranscriptView
          targetKey={conversationTargetKey(target)}
          entries={conv.entries}
          live={conv.live}
          hasMoreOlder={conv.hasMoreOlder}
          loadingOlder={conv.loadingOlder}
          onLoadOlder={() => void conv.loadOlder()}
          onInspectTicket={onInspectTicket}
          onOpenTasks={() => onInspectTicket(ticket.id, "tasks")}
          findOpen={findOpen}
          onCloseFind={() => setFindOpen(false)}
          needsAttention={ticketView.pendingInboxCount > 0}
        />

        {canSend ? (
          <Composer
            draftKey={`ticket:${project.id}:${ticket.id}`}
            projectId={project.id}
            tickets={projectState?.tickets}
            mode="ticket"
            busy={isRunning}
            canRetry={canRetry}
            modelChoice={modelChoice}
            modelLabel={modelLabel}
            queuedInputs={conv.queuedInputs}
            contextUsage={conv.contextUsage}
            usage={conv.usage}
            onSend={handleSend}
            onPause={canPause ? handlePause : undefined}
            onRetry={canRetry ? handleRetry : undefined}
            onCompact={isOpen ? handleCompact : undefined}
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
                disabled={actionBusy}
                onClick={() => void handleFork()}
              >
                {t("ticket.action.fork")}
              </Button>
            )}
          </div>
        )}
      </div>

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
        pending={actionBusy}
        error={closeError}
        onConfirm={handleConfirmClose}
      />
    </section>
  );
}

export function TicketStage({
  project,
  projectState,
  ticketId,
  loadingState,
  inspectorOpen,
  onInspectTicket,
  onFocusInspector,
  onToggleInspector,
  onTicketUpdated,
  onTicketDeleted,
  onForked,
  onOpenRouter,
  onOpenInbox,
  onRequestRefresh,
  onOpenSettings,
}: {
  readonly project: ProjectSummary;
  readonly projectState: ProjectState | undefined;
  readonly ticketId: TicketId;
  readonly loadingState: boolean;
  readonly inspectorOpen: boolean;
  readonly onInspectTicket: (ticketId: TicketId, tab?: InspectorTab) => void;
  readonly onFocusInspector: (ticketId: TicketId) => void;
  readonly onToggleInspector: () => void;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onTicketDeleted: (ticketId: TicketId) => void;
  readonly onForked: (forked: TicketView) => void;
  readonly onOpenRouter: () => void;
  readonly onOpenInbox: () => void;
  readonly onRequestRefresh: () => Promise<void>;
  readonly onOpenSettings: (section: SettingsSection) => void;
}) {
  const { t } = useI18n();
  const ticketView = useMemo(
    () => projectState?.tickets.find((item) => item.ticket.id === ticketId),
    [projectState, ticketId],
  );

  if (!ticketView) {
    return (
      <section className="ev-page">
        <div className="ev-stage-empty">
          <p className="ev-inline-muted">
            {loadingState ? t("common.loading") : t("ticket.notFound")}
          </p>
          {!loadingState && (
            <Button hierarchy="secondary" density="compact" onClick={onOpenRouter}>
              {t("chat.backToRouter")}
            </Button>
          )}
        </div>
      </section>
    );
  }

  if (ticketView.ticket.status === "draft") {
    return (
      <DraftTicketView
        project={project}
        ticketView={ticketView}
        inspectorOpen={inspectorOpen}
        onToggleInspector={onToggleInspector}
        onTicketUpdated={onTicketUpdated}
        onDeleted={() => onTicketDeleted(ticketId)}
        onRequestRefresh={onRequestRefresh}
        onOpenSettings={onOpenSettings}
      />
    );
  }

  return (
    <TicketExecutionView
      project={project}
      projectState={projectState}
      ticketView={ticketView}
      inspectorOpen={inspectorOpen}
      onInspectTicket={onInspectTicket}
      onFocusInspector={onFocusInspector}
      onTicketUpdated={onTicketUpdated}
      onRequestRefresh={onRequestRefresh}
      onForked={onForked}
      onOpenInbox={onOpenInbox}
    />
  );
}
