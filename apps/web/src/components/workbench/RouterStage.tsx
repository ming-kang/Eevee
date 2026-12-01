import {
  CompressIcon,
  DownloadIcon,
  PauseIcon,
  RefreshIcon,
  SearchIcon,
  ViewSidebarIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton } from "@earendil-works/elanor-react";
import type { MessageAttachment, ProjectState, ProjectSummary, TicketId } from "@eevee/protocol";
import { useCallback, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useMascot } from "../../lib/mascot.ts";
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
import { routerActivityStage } from "../../lib/workbench-state.ts";
import { Composer } from "../Composer.tsx";
import { EvTooltip } from "../EvTooltip.tsx";
import { RouterAvatar } from "../MascotAvatar.tsx";
import { TranscriptView } from "../TranscriptView.tsx";

export function RouterStage({
  project,
  projectState,
  inspectorOpen,
  onInspectTicket,
  onToggleInspector,
  onOpenInbox,
}: {
  readonly project: ProjectSummary;
  readonly projectState: ProjectState | undefined;
  readonly inspectorOpen: boolean;
  readonly onInspectTicket: (ticketId: TicketId) => void;
  readonly onToggleInspector: () => void;
  readonly onOpenInbox: () => void;
}) {
  const { t } = useI18n();
  const { mascot } = useMascot();
  const [findOpen, setFindOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const lastEscRef = useRef(0);

  const target = useMemo<ConversationTarget>(
    () => ({ kind: "router", projectId: project.id }),
    [project.id],
  );
  const conv = useConversationStream(target);

  const routerActivity = projectState?.router.activity ?? (conv.live.busy ? "running" : "idle");
  const isRunning = routerActivity === "running" || conv.live.busy;
  const isFailed = routerActivity === "failed";
  const routerFailure = projectState?.router.runFailure ?? conv.runFailure;
  const pendingInboxCount = useMemo(
    () => projectState?.inbox.filter((item) => item.status === "pending").length ?? 0,
    [projectState],
  );

  const handleSend = useCallback(
    async (text: string, attachments?: readonly MessageAttachment[]) => {
      await api.sendRouterMessage(project.id, {
        ...(text.length > 0 ? { text } : {}),
        ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      } as Parameters<typeof api.sendRouterMessage>[1]);
    },
    [project.id],
  );

  const handlePause = useCallback(async () => {
    setActionBusy(true);
    try {
      await api.pauseRouter(project.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setActionBusy(false);
    }
  }, [project.id]);

  const handleRetry = useCallback(async () => {
    setActionBusy(true);
    try {
      await api.retryRouter(project.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setActionBusy(false);
    }
  }, [project.id]);

  const handleCompact = useCallback(
    async (instructions?: string) => {
      setActionBusy(true);
      try {
        await api.compactRouter(project.id, instructions ? { instructions } : undefined);
        showToast(t("chat.action.compacted"));
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), "danger");
      } finally {
        setActionBusy(false);
      }
    },
    [project.id, t],
  );

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const all = await fetchAllConversationEntries(target);
      const md = formatTranscriptMarkdown(all, `${project.title} — Router`);
      downloadTextFile(`${project.id}-router.md`, md);
      showToast(t("chat.action.exported"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setExporting(false);
    }
  }, [exporting, target, project.id, project.title, t]);

  useShortcutLayer({
    id: `router-stage:${project.id}`,
    active: true,
    priority: SHORTCUT_PRIORITY.PAGE,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
        return true;
      }
      if (event.key === "Escape" && isRunning && !findOpen) {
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

  const modelLabel =
    conv.agent.modelLabel ??
    (projectState?.router.model
      ? `${projectState.router.model.provider}/${projectState.router.model.modelId}`
      : undefined);

  return (
    <section className="ev-page">
      <header className="ev-stage-header">
        <div className="ev-stage-header-lead">
          <RouterAvatar mascot={mascot} size={20} />
          <h1 className="ev-page-title">{t("nav.router")}</h1>
          <span className="ev-dot" data-stage={routerActivityStage(routerActivity)} />
          {modelLabel && <span className="ev-chip-id ev-stage-model-chip">{modelLabel}</span>}
        </div>

        <div className="ev-stage-header-actions">
          {pendingInboxCount > 0 && (
            <Button hierarchy="secondary" density="compact" onClick={onOpenInbox}>
              {t("router.pendingInboxButton", { count: pendingInboxCount })}
            </Button>
          )}
          {isRunning && (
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
          {isFailed && (
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<RefreshIcon width={14} height={14} />}
              disabled={actionBusy}
              onClick={() => void handleRetry()}
            >
              {t("common.retry")}
            </Button>
          )}
          <EvTooltip content={t("chat.action.compact")} side="bottom">
            <IconButton
              aria-label={t("chat.action.compact")}
              disabled={actionBusy}
              onClick={() => void handleCompact()}
            >
              <CompressIcon width={16} height={16} />
            </IconButton>
          </EvTooltip>
          <EvTooltip content={t("chat.action.exportMarkdown")} side="bottom">
            <IconButton
              aria-label={t("chat.action.exportMarkdown")}
              disabled={exporting}
              onClick={() => void handleExport()}
            >
              <DownloadIcon width={16} height={16} />
            </IconButton>
          </EvTooltip>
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
              onClick={onToggleInspector}
            >
              <ViewSidebarIcon width={17} height={17} />
            </IconButton>
          </EvTooltip>
        </div>
      </header>

      {conv.error && (
        <div className="ev-page-banner">
          <div className="ev-error-banner">{t("chat.streamError", { error: conv.error })}</div>
        </div>
      )}

      {isFailed && routerFailure && (
        <div className="ev-page-banner">
          <div className="ev-error-banner ev-error-row">
            <span className="ev-flex-1">
              {t("transcript.runInterrupted", { reason: routerFailure.reason })}
              {routerFailure.detail ? `: ${routerFailure.detail}` : ""}
            </span>
            <Button
              hierarchy="secondary"
              density="compact"
              iconStart={<RefreshIcon width={14} height={14} />}
              disabled={actionBusy}
              onClick={() => void handleRetry()}
            >
              {t("common.retry")}
            </Button>
          </div>
        </div>
      )}

      <TranscriptView
        targetKey={conversationTargetKey(target)}
        entries={conv.entries}
        live={conv.live}
        hasMoreOlder={conv.hasMoreOlder}
        loadingOlder={conv.loadingOlder}
        onLoadOlder={() => void conv.loadOlder()}
        onInspectTicket={onInspectTicket}
        findOpen={findOpen}
        onCloseFind={() => setFindOpen(false)}
        emptyState={
          <div className="ev-stage-empty">
            <RouterAvatar mascot={mascot} size={42} />
            <h2 className="ev-stage-empty-title">{t("router.emptyTitle")}</h2>
            <p className="ev-inline-muted">{t("router.emptyHint")}</p>
          </div>
        }
      />

      <Composer
        draftKey={`router:${project.id}`}
        projectId={project.id}
        tickets={projectState?.tickets}
        mode="router"
        busy={isRunning}
        canRetry={isFailed}
        modelLabel={modelLabel}
        queuedInputs={conv.queuedInputs}
        contextUsage={conv.contextUsage}
        usage={conv.usage}
        onSend={handleSend}
        onPause={handlePause}
        onRetry={handleRetry}
        onCompact={handleCompact}
      />
    </section>
  );
}
