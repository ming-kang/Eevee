import {
  AttachFileIcon,
  RefreshIcon,
  SendIcon,
  StopIcon,
} from "@earendil-works/elanor-icons-react";
import {
  Button,
  type ComposerActions,
  type ComposerChipDeletion,
  Composer as ElanorComposer,
  Stack,
} from "@earendil-works/elanor-react";
import {
  type ConversationUsageSummary,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type ModelChoice,
  type ProjectId,
  type QueuedConversationInput,
  type TicketView,
} from "@eevee/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { toProtocolAttachments } from "../lib/attachments.ts";
import {
  isMessageEmpty,
  type MessageChip,
  type MessageValue,
  messageText,
} from "../lib/composer-value.ts";
import { formatBytes } from "../lib/format.ts";
import { useI18n } from "../lib/i18n.ts";
import { showToast } from "../lib/toasts.ts";
import type { ContextUsage } from "../lib/transcript.ts";
import { updateGlobalRouterModel, useEngineSettingsAndModels } from "../lib/useEngineSettings.ts";
import { AttachmentLightbox, type LightboxImage } from "./AttachmentLightbox.tsx";
import { AttachmentPills } from "./AttachmentPills.tsx";
import { ComposerDockStats } from "./composer/ComposerDockStats.tsx";
import { ComposerSuggestions } from "./composer/ComposerSuggestions.tsx";
import { MessagePrompt } from "./composer/MessagePrompt.tsx";
import { renderMessageChip } from "./composer/messageChips.tsx";
import { useComposerDraft } from "./composer/useComposerDraft.ts";
import { EvTooltip } from "./EvTooltip.tsx";
import { ModelChoiceMenu } from "./ModelChoiceMenu.tsx";

const CHIP_DELETION: ComposerChipDeletion = "revert";

export type ComposerProps = {
  readonly draftKey: string;
  readonly projectId?: ProjectId;
  readonly tickets?: readonly TicketView[];
  readonly mode: "router" | "ticket";
  readonly busy: boolean;
  readonly canRetry?: boolean;
  readonly disabled?: boolean;
  readonly modelChoice?: ModelChoice;
  readonly modelLabel?: string;
  readonly queuedInputs?: readonly QueuedConversationInput[];
  readonly contextUsage?: ContextUsage;
  readonly usage?: ConversationUsageSummary;
  readonly onSend: (
    text: string,
    attachments?: readonly MessageAttachment[],
    modelOverride?: ModelChoice,
  ) => Promise<void>;
  readonly onPause?: () => Promise<void>;
  readonly onRetry?: () => Promise<void>;
  readonly onCompact?: (instructions?: string) => Promise<void>;
};

export function Composer({
  draftKey,
  projectId,
  tickets,
  mode,
  busy,
  canRetry = false,
  disabled = false,
  modelChoice,
  modelLabel,
  queuedInputs = [],
  contextUsage,
  usage,
  onSend,
  onPause,
  onRetry,
  onCompact,
}: ComposerProps) {
  const { t } = useI18n();
  const isRouter = mode === "router";
  const {
    settings: globalSettings,
    availableModels,
    refresh: refreshModels,
  } = useEngineSettingsAndModels(true);

  const draft = useComposerDraft(draftKey, disabled);
  const actionsRef = useRef<ComposerActions<MessageChip> | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [ticketModelOverride, setTicketModelOverride] = useState<ModelChoice | undefined>(
    undefined,
  );
  const [error, setError] = useState<string | undefined>(undefined);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | undefined>(undefined);

  useEffect(() => {
    void draftKey;
    setError(undefined);
    setTicketModelOverride(undefined);
  }, [draftKey]);

  const describeChip = useCallback(
    (chip: MessageChip) => {
      switch (chip.kind) {
        case "file":
          return `${t("composer.chip.file")}, ${chip.ref}`;
        case "ticket":
          return t("composer.chip.ticket");
        case "skill":
          return t("composer.chip.skill");
      }
    },
    [t],
  );

  const chipRemovedMessage = useCallback(
    (chip: MessageChip) => t("composer.chip.removed", { label: chip.label }),
    [t],
  );

  const chipSelectedMessage = useCallback(
    (chip: MessageChip, key: "Backspace" | "Delete") =>
      t("composer.chip.selected", { label: chip.label, description: describeChip(chip), key }),
    [t, describeChip],
  );

  const submit = async (value: MessageValue) => {
    const text = messageText(value).trim();
    const pendingAttachments = draft.attachmentsRef.current;
    if ((text.length === 0 && pendingAttachments.length === 0) || submitting || disabled) return;
    const submittedDraftKey = draftKey;

    if (onCompact && pendingAttachments.length === 0 && /^\/compact(?:\s|$)/.test(text)) {
      const instructions = text.slice("/compact".length).trim();
      setSubmitting(true);
      setError(undefined);
      actionsRef.current?.clearHistory();
      draft.updateValue([]);
      try {
        await onCompact(instructions.length > 0 ? instructions : undefined);
      } catch (err) {
        if (draft.restoreSubmitted(submittedDraftKey, value, [])) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (draft.mountedRef.current) setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    setError(undefined);
    actionsRef.current?.clearHistory();
    draft.updateValue([]);
    draft.updateAttachments([]);

    try {
      await onSend(
        text,
        pendingAttachments.length > 0 ? toProtocolAttachments(pendingAttachments) : undefined,
        !isRouter ? ticketModelOverride : undefined,
      );
      if (value.length > 0) draft.recordSent(submittedDraftKey, value);
    } catch (err) {
      if (draft.restoreSubmitted(submittedDraftKey, value, pendingAttachments)) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (draft.mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const expandAttachmentToText = (id: string) => {
    const target = draft.attachmentsRef.current.find((item) => item.id === id);
    if (target?.pastedText === undefined) return;
    actionsRef.current?.insert(target.pastedText, { at: "end", startLine: true });
    draft.updateAttachments(draft.attachmentsRef.current.filter((item) => item.id !== id));
  };

  const runAction = async (fn: (() => Promise<void>) | undefined) => {
    if (!fn) return;
    setError(undefined);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRouterModelChange = async (next: ModelChoice | undefined) => {
    if (!next) return;
    setSwitchingModel(true);
    try {
      await updateGlobalRouterModel(next);
      showToast(t("modelMenu.updated"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      if (draft.mountedRef.current) setSwitchingModel(false);
    }
  };

  const placeholder = isRouter
    ? busy
      ? t("composer.placeholder.routerBusy")
      : t("composer.placeholder.router")
    : busy
      ? t("composer.placeholder.ticketBusy")
      : t("composer.placeholder.ticket");

  const canSend =
    (!isMessageEmpty(draft.value) || draft.attachments.length > 0) && !submitting && !disabled;

  const effectiveTicketModel = ticketModelOverride ?? modelChoice;

  return (
    <div className="ev-dock">
      <div className="ev-dock-inner">
        <div className="ev-composer-outer">
          {queuedInputs.length > 0 && (
            <div
              className="ev-queued-tray"
              role="status"
              aria-label={t("chat.queued", { count: queuedInputs.length })}
            >
              <span className="ev-queued-count ev-mono ev-num">{queuedInputs.length}</span>
              <span className="ev-truncate ev-queued-text">
                {queuedInputs.map((item) => item.text).join(" · ")}
              </span>
            </div>
          )}

          <div className="ev-composer-stack">
            <ElanorComposer.Root
              value={draft.value}
              onValueChange={draft.updateValue}
              historyKey={draftKey}
              toText={messageText}
              renderChip={renderMessageChip}
              chipDeletion={CHIP_DELETION}
              getChipDescription={describeChip}
              getChipRemovedMessage={chipRemovedMessage}
              getChipSelectedMessage={chipSelectedMessage}
              onSubmit={(value) => void submit(value)}
              onAttach={(files) => void draft.appendFiles(files)}
              getPastedValue={draft.pastedValue}
              disabled={disabled}
              actionsRef={actionsRef}
            >
              <ElanorComposer.Panel className="ev-composer-form">
                {error && (
                  <ElanorComposer.Header className="ev-composer-header">
                    <div className="ev-error-banner">{error}</div>
                  </ElanorComposer.Header>
                )}

                <ElanorComposer.InputGroup className="ev-composer-frame">
                  <div className="ev-composer-drop-overlay">{t("composer.dropHint")}</div>
                  <AttachmentPills
                    attachments={draft.attachments}
                    onPreview={(att) =>
                      att.previewUrl
                        ? setLightboxImage({
                            src: att.previewUrl,
                            alt: att.name,
                            caption: `${att.name} (${formatBytes(att.size)})`,
                          })
                        : undefined
                    }
                    onExpandToText={expandAttachmentToText}
                    onRemove={(id) =>
                      draft.updateAttachments(draft.attachments.filter((item) => item.id !== id))
                    }
                  />

                  <MessagePrompt placeholder={placeholder} sentMessages={draft.sentHistory} />

                  <ElanorComposer.Controls className="ev-composer-bar">
                    <Stack
                      direction="row"
                      gap="xSmall"
                      align="center"
                      className="ev-composer-bar-group"
                    >
                      <EvTooltip content={t("composer.attach")} side="top">
                        <ElanorComposer.Attach
                          className="ev-composer-attach"
                          aria-label={t("composer.attach")}
                          disabled={draft.attachments.length >= MAX_MESSAGE_ATTACHMENTS}
                        >
                          <AttachFileIcon width={16} height={16} />
                        </ElanorComposer.Attach>
                      </EvTooltip>

                      {isRouter ? (
                        <ModelChoiceMenu
                          value={globalSettings?.models?.router}
                          models={availableModels}
                          placeholder={modelLabel ?? t("modelMenu.choose")}
                          placement="up"
                          variant="inline"
                          disabled={disabled}
                          busy={switchingModel}
                          ariaLabel={t("config.routerModel")}
                          onOpen={() => void refreshModels(false)}
                          onChange={(next) => void handleRouterModelChange(next)}
                        />
                      ) : (
                        <ModelChoiceMenu
                          value={effectiveTicketModel}
                          models={availableModels}
                          placeholder={modelLabel ?? t("modelMenu.followRouter")}
                          clearLabel={t("modelMenu.followRouter")}
                          placement="up"
                          variant="inline"
                          disabled={disabled}
                          ariaLabel={t("config.workerModel")}
                          onOpen={() => void refreshModels(false)}
                          onChange={setTicketModelOverride}
                        />
                      )}
                    </Stack>

                    <Stack direction="row" gap="xSmall" align="center" className="ev-push-end">
                      {canRetry && !busy && onRetry && (
                        <Button
                          type="button"
                          hierarchy="secondary"
                          density="compact"
                          iconStart={<RefreshIcon width={15} height={15} />}
                          onClick={() => void runAction(onRetry)}
                        >
                          {t("common.retry")}
                        </Button>
                      )}
                      {busy && onPause && (
                        <EvTooltip content={t("composer.pauseTitle")} side="top">
                          <ElanorComposer.Stop
                            aria-label={t("composer.pause")}
                            onClick={() => void runAction(onPause)}
                          >
                            <StopIcon />
                          </ElanorComposer.Stop>
                        </EvTooltip>
                      )}
                      <ElanorComposer.Submit aria-label={t("composer.send")} disabled={!canSend}>
                        <SendIcon />
                      </ElanorComposer.Submit>
                    </Stack>
                  </ElanorComposer.Controls>
                </ElanorComposer.InputGroup>
              </ElanorComposer.Panel>
              <ComposerSuggestions projectId={projectId} tickets={tickets} />
            </ElanorComposer.Root>
          </div>

          <ComposerDockStats
            mode={mode}
            modelChoice={isRouter ? globalSettings?.models?.router : effectiveTicketModel}
            contextUsage={contextUsage}
            usage={usage}
          />
        </div>
      </div>

      <AttachmentLightbox image={lightboxImage} onClose={() => setLightboxImage(undefined)} />
    </div>
  );
}
