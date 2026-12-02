import {
  CompressIcon,
  DownloadIcon,
  MoreHorizIcon,
  RefreshIcon,
  SearchIcon,
  ViewSidebarIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton, Menu } from "@earendil-works/elanor-react";
import type {
  MessageAttachment,
  ModelChoice,
  RunFailureSummary,
  SendMessageRequest,
  SendTicketMessageRequest,
  TicketId,
} from "@eevee/protocol";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import { modLabel } from "../../lib/shortcuts.ts";
import { showToast } from "../../lib/toasts.ts";
import {
  downloadTextFile,
  fetchAllConversationEntries,
  formatTranscriptMarkdown,
} from "../../lib/transcript-export.ts";
import {
  type ConversationStreamState,
  type ConversationTarget,
  conversationTargetKey,
  useConversationStream,
} from "../../lib/useConversationStream.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { TranscriptView } from "../TranscriptView.tsx";

export function buildSendMessageRequest(
  text: string,
  attachments?: readonly MessageAttachment[],
): SendMessageRequest {
  const list = attachments && attachments.length > 0 ? [...attachments] : undefined;
  if (text.length > 0) {
    return list ? { text, attachments: list } : { text };
  }
  return { attachments: list ?? [] };
}

export function buildSendTicketMessageRequest(
  text: string,
  attachments?: readonly MessageAttachment[],
  model?: ModelChoice,
): SendTicketMessageRequest {
  const list = attachments && attachments.length > 0 ? [...attachments] : undefined;
  if (text.length > 0) {
    return { text, ...(list ? { attachments: list } : {}), ...(model ? { model } : {}) };
  }
  return { attachments: list ?? [], ...(model ? { model } : {}) };
}

export type ConversationStageController = {
  readonly conv: ConversationStreamState;
  readonly findOpen: boolean;
  readonly setFindOpen: (open: boolean) => void;
  readonly toggleFind: () => void;
  readonly actionBusy: boolean;
  readonly exporting: boolean;
  readonly runBusyAction: (action: () => Promise<void>) => Promise<void>;
  readonly handlePause: () => Promise<void>;
  readonly handleRetry: () => Promise<void>;
  readonly handleCompact: (instructions?: string) => Promise<void>;
  readonly handleExport: () => Promise<void>;
};

export function useConversationStageController({
  shortcutId,
  target,
  canDoubleEscPause,
  doubleEscBlocked = false,
  onPause,
  onRetry,
  onCompact,
  exportTitle,
  exportFilename,
}: {
  readonly shortcutId: string;
  readonly target: ConversationTarget;
  readonly canDoubleEscPause: boolean | ((liveBusy: boolean) => boolean);
  readonly doubleEscBlocked?: boolean;
  readonly onPause: () => Promise<void>;
  readonly onRetry: () => Promise<void>;
  readonly onCompact: (instructions?: string) => Promise<void>;
  readonly exportTitle: string;
  readonly exportFilename: string;
}): ConversationStageController {
  const { t } = useI18n();
  const conv = useConversationStream(target);
  const [findOpen, setFindOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const lastEscRef = useRef(0);

  const toggleFind = useCallback(() => {
    setFindOpen((prev) => !prev);
  }, []);

  const runBusyAction = useCallback(async (action: () => Promise<void>) => {
    setActionBusy(true);
    try {
      await action();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setActionBusy(false);
    }
  }, []);

  const handlePause = useCallback(() => runBusyAction(onPause), [runBusyAction, onPause]);
  const handleRetry = useCallback(() => runBusyAction(onRetry), [runBusyAction, onRetry]);

  const handleCompact = useCallback(
    (instructions?: string) =>
      runBusyAction(async () => {
        await onCompact(instructions);
        showToast(t("chat.action.compacted"));
      }),
    [runBusyAction, onCompact, t],
  );

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const all = await fetchAllConversationEntries(target);
      const md = formatTranscriptMarkdown(all, exportTitle);
      downloadTextFile(exportFilename, md);
      showToast(t("chat.action.exported"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setExporting(false);
    }
  }, [exporting, target, exportTitle, exportFilename, t]);

  const doubleEscActive =
    typeof canDoubleEscPause === "function" ? canDoubleEscPause(conv.live.busy) : canDoubleEscPause;

  useShortcutLayer({
    id: shortcutId,
    active: true,
    priority: SHORTCUT_PRIORITY.PAGE,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
        return true;
      }
      if (event.key === "Escape" && doubleEscActive && !findOpen && !doubleEscBlocked) {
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

  return {
    conv,
    findOpen,
    setFindOpen,
    toggleFind,
    actionBusy,
    exporting,
    runBusyAction,
    handlePause,
    handleRetry,
    handleCompact,
    handleExport,
  };
}

export function ConversationStageShell({
  headerLead,
  headerActions,
  headerQuiet = false,
  inspectorOpen,
  onToggleInspector,
  showCompactAction = true,
  moreMenuBefore,
  moreMenuAfter,
  banners,
  controller,
  target,
  showFailureBanner,
  failure,
  canRetryFailure,
  retryLabel,
  isLanding = false,
  landingContent,
  onInspectTicket,
  onOpenTasks,
  needsAttention = false,
  footer,
  modals,
}: {
  readonly headerLead: ReactNode;
  readonly headerActions?: ReactNode;
  readonly headerQuiet?: boolean;
  readonly inspectorOpen: boolean;
  readonly onToggleInspector: () => void;
  readonly showCompactAction?: boolean;
  readonly moreMenuBefore?: ReactNode;
  readonly moreMenuAfter?: ReactNode;
  readonly banners?: ReactNode;
  readonly controller: ConversationStageController;
  readonly target: ConversationTarget;
  readonly showFailureBanner: boolean;
  readonly failure: RunFailureSummary | undefined;
  readonly canRetryFailure: boolean;
  readonly retryLabel?: string;
  readonly isLanding?: boolean;
  readonly landingContent?: ReactNode;
  readonly onInspectTicket: (ticketId: TicketId) => void;
  readonly onOpenTasks?: () => void;
  readonly needsAttention?: boolean;
  readonly footer: ReactNode;
  readonly modals?: ReactNode;
}) {
  const { t } = useI18n();
  const { conv, findOpen, setFindOpen, toggleFind, actionBusy, exporting } = controller;

  return (
    <section className="ev-page">
      <header className="ev-stage-header" data-quiet={headerQuiet || undefined}>
        <div className="ev-stage-header-lead">{headerLead}</div>

        <div className="ev-stage-header-actions">
          {headerActions}
          <EvTooltip
            content={t("project.findInChatTitle", { shortcut: `${modLabel()}F` })}
            side="bottom"
          >
            <IconButton aria-label={t("project.findInChat")} onClick={toggleFind}>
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
              onClick={onToggleInspector}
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
                  {moreMenuBefore}
                  {showCompactAction && (
                    <Menu.Item
                      className="ev-dropdown-item"
                      disabled={actionBusy}
                      onClick={() => void controller.handleCompact()}
                    >
                      <CompressIcon width={15} height={15} />
                      <span>{t("chat.action.compact")}</span>
                    </Menu.Item>
                  )}
                  <Menu.Item
                    className="ev-dropdown-item"
                    disabled={exporting}
                    onClick={() => void controller.handleExport()}
                  >
                    <DownloadIcon width={15} height={15} />
                    <span>{t("chat.action.exportMarkdown")}</span>
                  </Menu.Item>
                  {moreMenuAfter}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </header>

      {banners}

      {conv.error && (
        <div className="ev-page-banner">
          <div className="ev-error-banner">{t("chat.streamError", { error: conv.error })}</div>
        </div>
      )}

      {showFailureBanner && failure && (
        <div className="ev-page-banner">
          <div className="ev-error-banner ev-error-row">
            <span className="ev-flex-1">
              {t("transcript.runInterrupted", { reason: failure.reason })}
              {failure.detail ? `: ${failure.detail}` : ""}
            </span>
            {canRetryFailure && (
              <Button
                hierarchy="secondary"
                density="compact"
                iconStart={<RefreshIcon width={14} height={14} />}
                disabled={actionBusy}
                onClick={() => void controller.handleRetry()}
              >
                {retryLabel ?? t("common.retry")}
              </Button>
            )}
          </div>
        </div>
      )}

      <div className={`ev-chat-shell${isLanding ? " landing" : ""}`}>
        {isLanding && landingContent ? (
          landingContent
        ) : (
          <TranscriptView
            targetKey={conversationTargetKey(target)}
            entries={conv.entries}
            live={conv.live}
            hasMoreOlder={conv.hasMoreOlder}
            loadingOlder={conv.loadingOlder}
            onLoadOlder={() => void conv.loadOlder()}
            onInspectTicket={onInspectTicket}
            onOpenTasks={onOpenTasks}
            findOpen={findOpen}
            onCloseFind={() => setFindOpen(false)}
            needsAttention={needsAttention}
          />
        )}

        {footer}
      </div>

      {modals}
    </section>
  );
}
