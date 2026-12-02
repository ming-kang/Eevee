import {
  DeleteIcon,
  NotesIcon,
  PlayArrowIcon,
  SettingsIcon,
  ViewSidebarIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton, TextArea } from "@earendil-works/elanor-react";
import type { ModelChoice, ModelProfile, ProjectSummary, TicketView } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { shortPath } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import type { SettingsSection } from "../../lib/router.ts";
import { isNotReadyError } from "../../lib/ticket-editor.ts";
import { showToast } from "../../lib/toasts.ts";
import { useEngineSettingsAndModels } from "../../lib/useEngineSettings.ts";
import { ConfirmModal } from "../ConfirmModal.tsx";
import { type DropdownOption, EvDropdown } from "../EvDropdown.tsx";
import { EvTooltip } from "../EvTooltip.tsx";
import { InlineRename } from "../InlineRename.tsx";
import { ModelChoiceMenu } from "../ModelChoiceMenu.tsx";
import { TicketSpecEditor } from "./TicketSpecEditor.tsx";

export function DraftTicketView({
  project,
  ticketView,
  inspectorOpen,
  onToggleInspector,
  onTicketUpdated,
  onDeleted,
  onRequestRefresh,
  onOpenSettings,
}: {
  readonly project: ProjectSummary;
  readonly ticketView: TicketView;
  readonly inspectorOpen: boolean;
  readonly onToggleInspector: () => void;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onDeleted: () => void;
  readonly onRequestRefresh: () => Promise<void>;
  readonly onOpenSettings: (section: SettingsSection) => void;
}) {
  const { t } = useI18n();
  const { ticket } = ticketView;
  const { availableModels, refresh: refreshModels } = useEngineSettingsAndModels(true);

  const [prompt, setPrompt] = useState("");
  const [promptOpen, setPromptOpen] = useState(false);
  const [cwd, setCwd] = useState(project.workspaces[0] ?? "");
  const [profiles, setProfiles] = useState<readonly ModelProfile[]>([]);
  const [profile, setProfile] = useState<string>("");
  const [model, setModel] = useState<ModelChoice | undefined>(undefined);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<
    { readonly message: string; readonly notReady: boolean } | undefined
  >(undefined);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);

  const saveStatusRef = useRef<{
    readonly dirty: boolean;
    readonly saving: boolean;
    readonly save: () => Promise<boolean>;
  }>({ dirty: false, saving: false, save: async () => true });

  const handleSaveStatusChange = useCallback(
    (status: {
      readonly dirty: boolean;
      readonly saving: boolean;
      readonly save: () => Promise<boolean>;
    }) => {
      saveStatusRef.current = status;
    },
    [],
  );

  useEffect(() => {
    setCwd((prev) => (project.workspaces.includes(prev) ? prev : (project.workspaces[0] ?? "")));
  }, [project.workspaces]);

  useEffect(() => {
    void ticket.id;
    setPrompt("");
    setPromptOpen(false);
    setProfile("");
    setModel(undefined);
    setStartError(undefined);
  }, [ticket.id]);

  useEffect(() => {
    const controller = new AbortController();
    void api
      .getModelProfiles(controller.signal)
      .then((doc) => {
        if (!controller.signal.aborted) {
          setProfiles(Object.values(doc.profiles));
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const workspaceOptions = useMemo<DropdownOption[]>(
    () =>
      project.workspaces.map((ws) => ({
        value: ws,
        label: shortPath(ws),
        description: ws,
      })),
    [project.workspaces],
  );

  const profileOptions = useMemo<DropdownOption[]>(
    () => [
      { value: "", label: t("ticket.start.defaultProfile") },
      ...profiles.map((p) => ({
        value: p.id,
        label: p.id,
        description: `${p.model.provider}/${p.model.modelId}`,
      })),
    ],
    [profiles, t],
  );

  const handleStart = async () => {
    if (starting) return;
    setStarting(true);
    setStartError(undefined);
    try {
      if (saveStatusRef.current.dirty) {
        const savedOk = await saveStatusRef.current.save();
        if (!savedOk) {
          setStarting(false);
          return;
        }
      }
      const trimmedPrompt = prompt.trim();
      const res = await api.startTicket(project.id, ticket.id, {
        ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
        ...(cwd ? { cwd } : {}),
        ...(profile ? { profile } : {}),
        ...(model ? { model } : {}),
      });
      onTicketUpdated(res.ticket);
      showToast(t("ticket.startedToast", { ticketId: ticket.id }));
    } catch (err) {
      setStartError({
        message: err instanceof Error ? err.message : String(err),
        notReady: isNotReadyError(err),
      });
    } finally {
      setStarting(false);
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

  const handleDelete = async () => {
    setDeleting(true);
    setDeleteError(undefined);
    try {
      await api.deleteTicket(project.id, ticket.id);
      showToast(t("ticket.deletedToast", { ticketId: ticket.id }));
      setConfirmDelete(false);
      onDeleted();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section className="ev-page">
      <header className="ev-stage-header">
        <div className="ev-stage-header-lead">
          <span className="ev-ticket-draft-ring" aria-hidden="true" />
          <InlineRename
            value={ticket.title}
            ariaLabel={t("ticket.field.title")}
            editHint={t("ticket.renameHint")}
            onSave={handleRenameTitle}
          />
          <span className="ev-stage-id ev-mono">{ticket.id}</span>
        </div>
        <div className="ev-stage-header-actions">
          <EvTooltip content={t("ticket.deleteDraft")} side="bottom">
            <IconButton aria-label={t("ticket.deleteDraft")} onClick={() => setConfirmDelete(true)}>
              <DeleteIcon width={16} height={16} />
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
        </div>
      </header>

      <div className="ev-page-scroll">
        <div className="ev-draft-doc">
          <TicketSpecEditor
            projectId={project.id}
            ticketView={ticketView}
            onTicketUpdated={onTicketUpdated}
            onRequestRefresh={onRequestRefresh}
            onSaveStatusChange={handleSaveStatusChange}
            shortcutId={`draft-spec-save:${ticket.id}`}
          />

          <div className="ev-draft-launch">
            {startError && (
              <div className="ev-error-banner ev-error-row" role="alert">
                <span className="ev-flex-1">{startError.message}</span>
                {startError.notReady && (
                  <Button
                    hierarchy="secondary"
                    density="compact"
                    iconStart={<SettingsIcon width={14} height={14} />}
                    onClick={() => onOpenSettings("config")}
                  >
                    {t("readiness.openSettings")}
                  </Button>
                )}
              </div>
            )}

            {(promptOpen || prompt.trim().length > 0) && (
              <TextArea
                rows={3}
                value={prompt}
                disabled={starting}
                onValueChange={setPrompt}
                placeholder={t("ticket.start.promptPlaceholder")}
              />
            )}

            <div className="ev-draft-launch-bar">
              <div className="ev-draft-launch-controls">
                {workspaceOptions.length > 1 && (
                  <EvDropdown
                    value={cwd}
                    options={workspaceOptions}
                    density="compact"
                    disabled={starting}
                    ariaLabel={t("ticket.start.cwdLabel")}
                    className="ev-draft-launch-select"
                    onChange={setCwd}
                  />
                )}

                {profiles.length > 0 && (
                  <EvDropdown
                    value={profile}
                    options={profileOptions}
                    density="compact"
                    disabled={starting}
                    ariaLabel={t("ticket.start.profileLabel")}
                    className="ev-draft-launch-select"
                    onChange={(next) => {
                      setProfile(next);
                      if (next) setModel(undefined);
                    }}
                  />
                )}

                <ModelChoiceMenu
                  value={model}
                  models={availableModels}
                  placeholder={t("ticket.start.defaultWorkerModel")}
                  clearLabel={t("ticket.start.defaultWorkerModel")}
                  variant="inline"
                  placement="up"
                  disabled={starting || profile !== ""}
                  ariaLabel={t("ticket.start.modelLabel")}
                  onOpen={() => void refreshModels(false)}
                  onChange={setModel}
                />

                <EvTooltip content={t("ticket.start.promptLabel")} side="top">
                  <IconButton
                    aria-label={t("ticket.start.promptLabel")}
                    aria-pressed={promptOpen || prompt.trim().length > 0}
                    onClick={() => setPromptOpen((prev) => !prev)}
                  >
                    <NotesIcon width={15} height={15} />
                  </IconButton>
                </EvTooltip>
              </div>

              <Button
                hierarchy="primary"
                density="compact"
                iconStart={<PlayArrowIcon width={15} height={15} />}
                pending={starting}
                onClick={() => void handleStart()}
              >
                {t("ticket.start.submit")}
              </Button>
            </div>
          </div>
        </div>
      </div>

      <ConfirmModal
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t("ticket.deleteDraftConfirmTitle", { title: ticket.title })}
        description={t("ticket.deleteDraftConfirmBody")}
        confirmLabel={t("ticket.deleteDraft")}
        tone="danger"
        pending={deleting}
        error={deleteError}
        onConfirm={handleDelete}
      />
    </section>
  );
}
