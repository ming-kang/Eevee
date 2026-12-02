import type { ProjectSummary } from "@eevee/protocol";
import { useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";
import { buildWorkbenchPaletteItems } from "../../lib/workbench-palette.ts";
import { ArtifactPreviewDrawer } from "../ArtifactPreviewDrawer.tsx";
import { CommandPalette } from "../CommandPalette.tsx";
import { ConfirmModal } from "../ConfirmModal.tsx";
import { ProjectModal } from "../ProjectModal.tsx";
import { SettingsView } from "../SettingsView.tsx";
import { ShortcutSheet } from "../ShortcutSheet.tsx";
import { ToastHost } from "../ToastHost.tsx";
import { CreateDraftModal } from "./CreateDraftModal.tsx";
import { ProjectEditModal } from "./ProjectEditModal.tsx";
import type { WorkbenchController } from "./useWorkbenchController.ts";

export function WorkbenchOverlays({ controller }: { readonly controller: WorkbenchController }) {
  const { t } = useI18n();
  const [deletingProject, setDeletingProject] = useState<ProjectSummary | undefined>(undefined);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);

  const {
    route,
    navigate,
    closeSettings,
    projectsStore,
    activeProject,
    projectState,
    theme,
    selectProject,
    selectSection,
    openTicketInStage,
    openSettings,
    layout,
    handleToggleInspector,
    handleDraftCreated,
    handleProjectDeleted,
    newProjectOpen,
    setNewProjectOpen,
    createDraftOpen,
    setCreateDraftOpen,
    editingProject,
    setEditingProject,
    paletteOpen,
    setPaletteOpen,
    shortcutsOpen,
    setShortcutsOpen,
  } = controller;

  const handleConfirmDeleteProject = async () => {
    if (!deletingProject) return;
    setDeletingBusy(true);
    setDeleteError(undefined);
    try {
      await api.deleteProject(deletingProject.id);
      const removedId = deletingProject.id;
      const removedTitle = deletingProject.title;
      setDeletingProject(undefined);
      showToast(t("project.delete.deleted", { title: removedTitle }));
      handleProjectDeleted(removedId);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingBusy(false);
    }
  };

  const paletteItems = useMemo(
    () =>
      buildWorkbenchPaletteItems({
        t,
        projects: projectsStore.projects,
        summaries: projectsStore.summaries,
        activeProject,
        activeState: projectState.state,
        themePreference: theme.preference,
        onSelectProject: selectProject,
        onSelectRouter: () => selectSection({ kind: "router" }),
        onSelectInbox: () => selectSection({ kind: "inbox" }),
        onSelectTicket: openTicketInStage,
        onSelectMemory: () => selectSection({ kind: "memory" }),
        onSelectUsage: () => selectSection({ kind: "usage" }),
        onEditProject: activeProject ? () => setEditingProject(activeProject) : undefined,
        onCreateDraft: () => setCreateDraftOpen(true),
        onNewProject: () => setNewProjectOpen(true),
        onOpenSettings: () => openSettings("general"),
        onCycleTheme: theme.cycle,
        onOpenShortcuts: () => setShortcutsOpen(true),
        onToggleNav: layout.toggleNav,
        onToggleInspector: handleToggleInspector,
      }),
    [
      t,
      projectsStore.projects,
      projectsStore.summaries,
      activeProject,
      projectState.state,
      theme.preference,
      theme.cycle,
      selectProject,
      selectSection,
      openTicketInStage,
      setEditingProject,
      setCreateDraftOpen,
      setNewProjectOpen,
      openSettings,
      setShortcutsOpen,
      layout.toggleNav,
      handleToggleInspector,
    ],
  );

  return (
    <>
      {route.name === "settings" && (
        <SettingsView
          section={route.section}
          onSelectSection={(next) => navigate({ name: "settings", section: next })}
          onClose={closeSettings}
        />
      )}

      <ProjectModal
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        onCreated={(created) => {
          projectsStore.upsertProject(created);
          selectProject(created.id);
        }}
      />

      <ProjectEditModal
        project={editingProject}
        onClose={() => setEditingProject(undefined)}
        onUpdated={(updated) => {
          projectsStore.upsertProject(updated);
          setEditingProject((prev) => (prev?.id === updated.id ? updated : prev));
        }}
        onRequestDelete={(target) => {
          setEditingProject(undefined);
          setDeleteError(undefined);
          setDeletingProject(target);
        }}
      />

      <CreateDraftModal
        open={createDraftOpen}
        projectId={activeProject?.id}
        onOpenChange={setCreateDraftOpen}
        onCreated={handleDraftCreated}
      />

      <ConfirmModal
        open={deletingProject !== undefined}
        onOpenChange={(next) => {
          if (!next) setDeletingProject(undefined);
        }}
        title={t("project.delete.title", { title: deletingProject?.title ?? "" })}
        description={
          <span>
            {t("project.delete.bodyPrefix")}
            <strong>{t("project.delete.bodyStrong")}</strong>
            {t("project.delete.bodySuffix")}
          </span>
        }
        confirmLabel={t("project.delete.confirm")}
        tone="danger"
        pending={deletingBusy}
        error={deleteError}
        onConfirm={handleConfirmDeleteProject}
      />

      <CommandPalette
        open={paletteOpen}
        items={paletteItems}
        onClose={() => setPaletteOpen(false)}
      />
      <ShortcutSheet open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
      <ArtifactPreviewDrawer />
      <ToastHost />
    </>
  );
}
