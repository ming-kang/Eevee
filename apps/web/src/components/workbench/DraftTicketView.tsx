import {
  DeleteIcon,
  PlayArrowIcon,
  SettingsIcon,
  ViewSidebarIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, Field, IconButton, TextArea } from "@earendil-works/elanor-react";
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
          <span className="ev-chip-id">{ticket.id}</span>
          <span className="eevee-badge">{t("ticket.status.draft")}</span>
          <h1 className="ev-page-title">{ticket.title}</h1>
        </div>
        <div className="ev-stage-header-actions">
          <Button
            hierarchy="tertiary"
            semantic="negative"
            density="compact"
            iconStart={<DeleteIcon width={15} height={15} />}
            onClick={() => setConfirmDelete(true)}
          >
            {t("ticket.deleteDraft")}
          </Button>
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

      <div className="ev-page-scroll">
        <div className="ev-draft-layout">
          <div className="ev-draft-card">
            <div className="ev-draft-card-head">
              <h2 className="ev-section-title">{t("ticket.draft.specHeading")}</h2>
              <span className="ev-inline-muted">{t("ticket.draft.specHint")}</span>
            </div>
            <TicketSpecEditor
              projectId={project.id}
              ticketView={ticketView}
              onTicketUpdated={onTicketUpdated}
              onRequestRefresh={onRequestRefresh}
              onSaveStatusChange={handleSaveStatusChange}
              shortcutId={`draft-spec-save:${ticket.id}`}
            />
          </div>

          <div className="ev-draft-card ev-draft-start-card">
            <div className="ev-draft-card-head">
              <h2 className="ev-section-title">{t("ticket.start.heading")}</h2>
              <span className="ev-inline-muted">{t("ticket.start.hint")}</span>
            </div>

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

            <div className="ev-form-stack">
              <Field.Root>
                <Field.Label>{t("ticket.start.promptLabel")}</Field.Label>
                <TextArea
                  rows={3}
                  value={prompt}
                  disabled={starting}
                  onValueChange={setPrompt}
                  placeholder={t("ticket.start.promptPlaceholder")}
                />
              </Field.Root>

              <div className="ev-draft-start-grid">
                <Field.Root>
                  <Field.Label>{t("ticket.start.cwdLabel")}</Field.Label>
                  <EvDropdown
                    value={cwd}
                    options={workspaceOptions}
                    disabled={starting || workspaceOptions.length <= 1}
                    ariaLabel={t("ticket.start.cwdLabel")}
                    onChange={setCwd}
                  />
                </Field.Root>

                <Field.Root>
                  <Field.Label>{t("ticket.start.profileLabel")}</Field.Label>
                  <EvDropdown
                    value={profile}
                    options={profileOptions}
                    disabled={starting}
                    ariaLabel={t("ticket.start.profileLabel")}
                    onChange={(next) => {
                      setProfile(next);
                      if (next) setModel(undefined);
                    }}
                  />
                </Field.Root>

                <Field.Root>
                  <Field.Label>{t("ticket.start.modelLabel")}</Field.Label>
                  <ModelChoiceMenu
                    value={model}
                    models={availableModels}
                    placeholder={t("ticket.start.defaultWorkerModel")}
                    clearLabel={t("ticket.start.defaultWorkerModel")}
                    variant="field"
                    disabled={starting || profile !== ""}
                    ariaLabel={t("ticket.start.modelLabel")}
                    onOpen={() => void refreshModels(false)}
                    onChange={setModel}
                  />
                </Field.Root>
              </div>

              <div className="ev-draft-start-actions">
                <Button
                  hierarchy="primary"
                  iconStart={<PlayArrowIcon width={16} height={16} />}
                  pending={starting}
                  onClick={() => void handleStart()}
                >
                  {t("ticket.start.submit")}
                </Button>
              </div>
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
