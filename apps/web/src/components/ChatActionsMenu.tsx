import {
  AddIcon,
  ClearAllIcon,
  CloseIcon,
  CompressIcon,
  DownloadIcon,
  MoreHorizIcon,
} from "@earendil-works/elanor-icons-react";
import {
  Button,
  Field,
  IconButton,
  Input,
  Modal,
  Popover,
  TextArea,
} from "@earendil-works/elanor-react";
import type {
  EntryRecordPayload,
  ProjectSummary,
  WorkerBoardItemPayload,
  WorkerId,
} from "@eevee/protocol";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { useI18n } from "../lib/i18n.ts";
import { showToast } from "../lib/toasts.ts";
import {
  downloadTextFile,
  fetchAllConversationEntries,
  formatTranscriptMarkdown,
} from "../lib/transcript-export.ts";
import { EvTooltip } from "./EvTooltip.tsx";

export function ChatActionsMenu({
  project,
  worker,
  entries,
  disabled,
  onCompact,
  onOpenWorker,
}: {
  readonly project: ProjectSummary;
  readonly worker?: WorkerBoardItemPayload;
  readonly entries: readonly EntryRecordPayload[];
  readonly disabled: boolean;
  readonly onCompact: () => Promise<void>;
  readonly onOpenWorker: (workerId: WorkerId) => void;
}) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [workerTitle, setWorkerTitle] = useState("");
  const [workerPrompt, setWorkerPrompt] = useState("");
  const [workerCwd, setWorkerCwd] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  const isRouter = worker === undefined;
  const isOpenWorker = worker !== undefined && worker.status !== "closed";

  const handleCompact = async (closeConfirmModal = false) => {
    setMenuOpen(false);
    setBusyAction(true);
    try {
      await onCompact();
      if (closeConfirmModal) setConfirmClearOpen(false);
      showToast(isRouter ? t("chat.action.cleared") : t("chat.action.compacted"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setBusyAction(false);
    }
  };

  const handleExport = async () => {
    setMenuOpen(false);
    setBusyAction(true);
    try {
      const ref = worker ? worker.id : "router";
      const allEntries = await fetchAllConversationEntries(project.id, ref);
      const source = allEntries.length > 0 ? allEntries : entries;
      const title = worker ? `${project.title} — ${worker.name}` : project.title;
      const slug = (worker ? `${project.id}-${worker.id}` : project.id).replace(
        /[^a-zA-Z0-9_-]+/g,
        "-",
      );
      downloadTextFile(`${slug}.md`, formatTranscriptMarkdown(source, title));
      showToast(t("chat.action.exported"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setBusyAction(false);
    }
  };

  const handleCloseWorker = async () => {
    if (!worker) return;
    setBusyAction(true);
    try {
      await api.updateTicket(project.id, worker.ticketId, { status: "cancelled" });
      setConfirmCloseOpen(false);
      showToast(t("chat.action.workerClosed"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setBusyAction(false);
    }
  };

  const handleSpawnWorker = async () => {
    const prompt = workerPrompt.trim();
    const title = workerTitle.trim();
    const cwd = workerCwd.trim();
    if (!prompt && !title) return;
    setBusyAction(true);
    try {
      const res = await api.spawnWorker(project.id, {
        ...(title ? { title, name: title } : {}),
        ...(prompt ? { prompt } : {}),
        ...(cwd ? { cwd } : {}),
      });
      setSpawnOpen(false);
      setWorkerTitle("");
      setWorkerPrompt("");
      setWorkerCwd("");
      onOpenWorker(res.workerId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <>
      <Popover.Root open={menuOpen} onOpenChange={setMenuOpen}>
        <EvTooltip content={t("chat.actions.title")} side="bottom">
          <Popover.Trigger
            render={
              <IconButton aria-label={t("chat.actions.title")} disabled={busyAction}>
                <MoreHorizIcon width={18} height={18} />
              </IconButton>
            }
          />
        </EvTooltip>
        <Popover.Portal>
          <Popover.Positioner side="bottom" align="end" sideOffset={6} style={{ zIndex: 1300 }}>
            <Popover.Popup className="ev-action-menu">
              {!isRouter && !disabled && (
                <button
                  type="button"
                  className="ev-action-menu-item"
                  onClick={() => void handleCompact(false)}
                >
                  <CompressIcon width={15} height={15} />
                  <span>{t("chat.action.compact")}</span>
                  <span className="ev-action-menu-kbd ev-mono">/compact</span>
                </button>
              )}
              {isRouter && !disabled && (
                <button
                  type="button"
                  className="ev-action-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    setConfirmClearOpen(true);
                  }}
                >
                  <ClearAllIcon width={15} height={15} />
                  <span>{t("chat.action.clear")}</span>
                  <span className="ev-action-menu-kbd ev-mono">/clear</span>
                </button>
              )}
              <button
                type="button"
                className="ev-action-menu-item"
                disabled={entries.length === 0}
                onClick={() => void handleExport()}
              >
                <DownloadIcon width={15} height={15} />
                <span>{t("chat.action.exportMarkdown")}</span>
              </button>
              <div className="ev-action-menu-sep" />
              <button
                type="button"
                className="ev-action-menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  setWorkerCwd(project.workspaces[0] ?? "");
                  setSpawnOpen(true);
                }}
              >
                <AddIcon width={15} height={15} />
                <span>{t("chat.action.newWorker")}</span>
              </button>
              {isOpenWorker && (
                <button
                  type="button"
                  className="ev-action-menu-item danger"
                  onClick={() => {
                    setMenuOpen(false);
                    setConfirmCloseOpen(true);
                  }}
                >
                  <CloseIcon width={15} height={15} />
                  <span>{t("chat.action.closeWorker")}</span>
                </button>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>

      <Modal.Root
        open={confirmClearOpen}
        onOpenChange={(open) => !open && setConfirmClearOpen(false)}
      >
        <Modal.Portal>
          <Modal.Backdrop />
          <Modal.Viewport>
            <Modal.Popup>
              <Modal.Title>{t("chat.action.clear")}</Modal.Title>
              <Modal.Body>{t("chat.action.clearConfirm")}</Modal.Body>
              <Modal.Actions>
                <Button
                  hierarchy="tertiary"
                  density="compact"
                  onClick={() => setConfirmClearOpen(false)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  hierarchy="primary"
                  density="compact"
                  pending={busyAction}
                  onClick={() => void handleCompact(true)}
                >
                  {t("chat.action.clear")}
                </Button>
              </Modal.Actions>
            </Modal.Popup>
          </Modal.Viewport>
        </Modal.Portal>
      </Modal.Root>

      <Modal.Root
        open={confirmCloseOpen}
        onOpenChange={(open) => !open && setConfirmCloseOpen(false)}
      >
        <Modal.Portal>
          <Modal.Backdrop />
          <Modal.Viewport>
            <Modal.Popup>
              <Modal.Title>{t("chat.action.closeWorker")}</Modal.Title>
              <Modal.Body>
                {worker ? t("chat.action.closeWorkerConfirm", { name: worker.name }) : ""}
              </Modal.Body>
              <Modal.Actions>
                <Button
                  hierarchy="tertiary"
                  density="compact"
                  onClick={() => setConfirmCloseOpen(false)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  hierarchy="primary"
                  density="compact"
                  pending={busyAction}
                  onClick={() => void handleCloseWorker()}
                >
                  {t("chat.action.closeWorker")}
                </Button>
              </Modal.Actions>
            </Modal.Popup>
          </Modal.Viewport>
        </Modal.Portal>
      </Modal.Root>

      <Modal.Root open={spawnOpen} onOpenChange={(open) => !open && setSpawnOpen(false)}>
        <Modal.Portal>
          <Modal.Backdrop />
          <Modal.Viewport>
            <Modal.Popup>
              <Modal.Title>{t("chat.action.newWorker")}</Modal.Title>
              <Modal.Body>
                <div className="ev-form-stack">
                  <Field.Root>
                    <Field.Label>{t("chat.spawn.title")}</Field.Label>
                    <Input
                      type="text"
                      value={workerTitle}
                      onValueChange={setWorkerTitle}
                      placeholder={t("chat.spawn.titlePlaceholder")}
                    />
                  </Field.Root>
                  <Field.Root>
                    <Field.Label>{t("chat.spawn.prompt")}</Field.Label>
                    <TextArea
                      rows={4}
                      value={workerPrompt}
                      onValueChange={setWorkerPrompt}
                      placeholder={t("chat.spawn.promptPlaceholder")}
                    />
                  </Field.Root>
                  {project.workspaces.length > 1 && (
                    <Field.Root>
                      <Field.Label>cwd</Field.Label>
                      <Input type="text" value={workerCwd} onValueChange={setWorkerCwd} />
                    </Field.Root>
                  )}
                </div>
              </Modal.Body>
              <Modal.Actions>
                <Button hierarchy="tertiary" density="compact" onClick={() => setSpawnOpen(false)}>
                  {t("common.cancel")}
                </Button>
                <Button
                  hierarchy="primary"
                  density="compact"
                  disabled={!workerPrompt.trim() && !workerTitle.trim()}
                  pending={busyAction}
                  onClick={() => void handleSpawnWorker()}
                >
                  {t("common.create")}
                </Button>
              </Modal.Actions>
            </Modal.Popup>
          </Modal.Viewport>
        </Modal.Portal>
      </Modal.Root>
    </>
  );
}
