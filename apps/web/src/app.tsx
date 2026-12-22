import { ProjectId, type ProjectSummary } from "@eevee/protocol";
import type { ProjectSummariesStreamEvent } from "@eevee/protocol/client";
import { Plus, RotateCw } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  invalidateWorkspaceFiles,
  isRetiredProject,
  retireProject,
  useQuery,
  useStream,
} from "./api.ts";
import { THEME_PRESET_LABELS } from "./appearance.tsx";
import {
  attentionBadge,
  attentionEvents,
  attentionTitle,
  notificationsEnabled,
  notifyAttention,
} from "./attention.ts";
import type { BoardSelection } from "./board.ts";
import { type Command, settingsCommands } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { type ProjectActivity, updateProjectActivity } from "./project-activity.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { cleanupProjectClientState, getProjectIcon, setProjectIcon } from "./project-client.ts";
import { refreshReadiness, useReadiness } from "./readiness.tsx";
import type { SettingsSection } from "./settings.tsx";
import { readStorage, removeStorage, writeStorage } from "./storage.ts";
import { THEME_PRESETS, useTheme } from "./theme.ts";
import { showToast } from "./toast.tsx";
import { Empty, ErrorLine } from "./ui.tsx";
import { CommandPalette, type Overlay, Workbench } from "./workbench.tsx";
import { SettingsButton } from "./workbench-sidebar.tsx";

const ShortcutsDialog = lazy(() =>
  import("./global-commands.tsx").then((m) => ({ default: m.ShortcutsDialog })),
);
const ProjectEditor = lazy(() =>
  import("./projects.tsx").then((m) => ({ default: m.ProjectEditor })),
);
const Settings = lazy(() => import("./settings.tsx").then((m) => ({ default: m.Settings })));

const projectKey = "eevee:selected-project";

type AppDialog =
  | { kind: "new" }
  | { kind: "project"; id: ProjectId }
  | { kind: "settings"; tab: SettingsSection; provider?: string };

const connectProjectSummaries = (signal: AbortSignal) => api.streamProjectSummaries({ signal });

export function App() {
  const { t, locale, setLocale } = useI18n();
  const { setPreference, setPreset } = useTheme();
  const attention = useReadiness();
  const [projectsRevision, setProjectsRevision] = useState(0);
  const loaded = useQuery(api.listProjects, projectsRevision);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const previousProjectList = useRef<readonly ProjectSummary[]>([]);
  const [activity, setActivity] = useState<ProjectActivity>({});
  useStream(
    connectProjectSummaries,
    useCallback((event: ProjectSummariesStreamEvent) => {
      if (event.type === "removed") {
        cleanupProjectClientState(event.projectId);
        setProjects((current) => current.filter(({ id }) => id !== event.projectId));
      }
      setActivity((current) => updateProjectActivity(current, event));
      return undefined;
    }, []),
  );
  const [selected, setSelected] = useState(() => {
    const id = readStorage(projectKey);
    return ProjectId.is(id) ? id : null;
  });
  const [incoming, setIncoming] = useState<{ projectId: ProjectId; selection: BoardSelection }>();
  const previousActivity = useRef<ProjectActivity>({});
  useEffect(() => {
    document.title = attentionTitle(attentionBadge(activity));
    const events = attentionEvents(previousActivity.current, activity);
    previousActivity.current = activity;
    if (!events.length || !notificationsEnabled() || document.visibilityState !== "hidden") return;
    for (const event of events) {
      const projectName = projects.find(({ id }) => id === event.projectId)?.title ?? "Eevee";
      if (event.kind === "question")
        notifyAttention(
          "Eevee",
          t("{count} new questions in {project}", {
            count: event.count,
            project: projectName,
          }),
          `question:${event.projectId}`,
        );
      else if (event.kind === "router-failed")
        notifyAttention(
          "Eevee",
          t("Router failed in {project}", { project: projectName }),
          `router-failed:${event.projectId}`,
        );
      else
        notifyAttention(
          "Eevee",
          t("Router replied in {project}", { project: projectName }),
          `router-reply:${event.projectId}`,
        );
    }
  }, [activity, projects, t]);
  const [dialog, setDialog] = useState<AppDialog>();
  const [overlay, setOverlay] = useState<Overlay>();
  useEffect(() => {
    if (dialog?.kind === "settings") {
      return () => {
        refreshReadiness();
      };
    }
  }, [dialog?.kind]);
  useEffect(() => {
    if (!loaded.data) return;
    const next = loaded.data.projects;
    const ids = new Set(next.map(({ id }) => id));
    for (const { id } of previousProjectList.current) {
      if (!ids.has(id)) retireProject(id);
    }
    previousProjectList.current = next;
    setProjects(next.filter(({ id }) => !isRetiredProject(id)));
  }, [loaded.data]);
  const project = projects.find((item) => item.id === selected) ?? projects[0];
  const editingProject =
    dialog?.kind === "project" ? projects.find(({ id }) => id === dialog.id) : undefined;
  const closeDialog = useCallback(() => setDialog(undefined), []);
  const openSettings = useCallback(
    (tab: SettingsSection = "general", provider?: string) =>
      setDialog({ kind: "settings", tab, provider }),
    [],
  );
  const newProject = useCallback(() => setDialog({ kind: "new" }), []);
  const activeProjectId = project?.id;
  const editProject = useCallback(
    (id = activeProjectId) => {
      if (id) setDialog({ kind: "project", id });
    },
    [activeProjectId],
  );
  const appearance = useMemo<Command[]>(() => {
    if (overlay !== "palette") return [];
    const nextLocale = locale === "en" ? "zh-CN" : "en";
    return [
      ...THEME_PRESETS.map((id) => ({
        id,
        group: t("Appearance"),
        label: t("Switch theme: {theme}", { theme: t(THEME_PRESET_LABELS[id]) }),
        keywords: `Theme ${id} ${THEME_PRESET_LABELS[id]}`,
        run: () => setPreset(id),
      })),
      {
        id: "scheme-light",
        group: t("Appearance"),
        label: t("Switch to light mode"),
        keywords: "theme light color scheme",
        run: () => setPreference("light"),
      },
      {
        id: "scheme-dark",
        group: t("Appearance"),
        label: t("Switch to dark mode"),
        keywords: "theme dark color scheme",
        run: () => setPreference("dark"),
      },
      {
        id: "scheme-system",
        group: t("Appearance"),
        label: t("Use system theme"),
        keywords: "theme system auto color scheme",
        run: () => setPreference("system"),
      },
      {
        id: "locale",
        group: t("Appearance"),
        label: t("Switch to {language}", { language: nextLocale === "en" ? "English" : "中文" }),
        keywords: "Language 语言 中文 English",
        run: () => setLocale(nextLocale),
      },
    ];
  }, [overlay, locale, t, setPreset, setPreference, setLocale]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && !event.altKey && !event.shiftKey && key === "k") {
        event.preventDefault();
        setOverlay((current) => (current === "palette" ? undefined : "palette"));
      } else if (mod && !event.altKey && event.shiftKey && (key === "p" || event.code === "KeyP")) {
        event.preventDefault();
        setOverlay((current) => (current === "palette" ? undefined : "palette"));
      } else if (
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "p" || event.code === "KeyP")
      ) {
        event.preventDefault();
        setOverlay((current) => (current === "quick-open" ? undefined : "quick-open"));
      } else if (
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        (key === "," || event.code === "Comma")
      ) {
        event.preventDefault();
        setDialog((current) =>
          current?.kind === "settings" ? undefined : { kind: "settings", tab: "general" },
        );
      } else if (
        mod &&
        !event.altKey &&
        event.shiftKey &&
        (key === "," || key === "<" || event.code === "Comma") &&
        activeProjectId
      ) {
        event.preventDefault();
        setDialog((current) =>
          current?.kind === "project" && current.id === activeProjectId
            ? undefined
            : { kind: "project", id: activeProjectId },
        );
      } else if (
        event.key === "?" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !(
          event.target instanceof HTMLElement &&
          (event.target.isContentEditable || event.target.closest("input, textarea, select"))
        )
      ) {
        event.preventDefault();
        setOverlay("shortcuts");
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [activeProjectId]);
  const select = useCallback((id: ProjectId, selection?: BoardSelection) => {
    if (selection && isRetiredProject(id)) {
      showToast("Quoted source is unavailable", id);
      return;
    }
    setIncoming(selection ? { projectId: id, selection } : undefined);
    writeStorage(projectKey, id);
    setSelected(id);
  }, []);
  return (
    <>
      {project ? (
        <Workbench
          key={project.id}
          initialSelection={incoming?.projectId === project.id ? incoming.selection : undefined}
          project={project}
          projects={projects}
          activity={activity}
          select={select}
          edit={editProject}
          create={newProject}
          settings={openSettings}
          attention={attention}
          overlay={overlay}
          setOverlay={setOverlay}
          appearance={appearance}
        />
      ) : (
        <main className="welcome">
          <ProjectAvatar logo />
          <h1>Eevee</h1>
          <ErrorLine message={loaded.error} />
          {loaded.error ? (
            <button
              type="button"
              className="primary"
              onClick={() => setProjectsRevision((current) => current + 1)}
            >
              <RotateCw /> {t("Retry")}
            </button>
          ) : loaded.data || projectsRevision > 0 ? (
            <button type="button" className="primary" onClick={newProject}>
              <Plus /> {t("New project")}
            </button>
          ) : (
            <Empty>{t("Connecting…")}</Empty>
          )}
          <SettingsButton
            className="button"
            attention={attention}
            open={() => openSettings(attention?.section, attention?.provider)}
          />
        </main>
      )}
      {(dialog?.kind === "new" || dialog?.kind === "project") && (
        <Suspense fallback={null}>
          <ProjectEditor
            key={`project-editor:${editingProject?.id ?? "new"}`}
            project={editingProject}
            icon={editingProject ? getProjectIcon(editingProject.id) : undefined}
            close={closeDialog}
            deleted={(id) => {
              const index = projects.findIndex((item) => item.id === id);
              const adjacent = projects[index + 1] ?? projects[index - 1];
              setProjects((current) => current.filter((item) => item.id !== id));
              cleanupProjectClientState(id);
              if (project?.id === id) {
                if (adjacent) select(adjacent.id);
                else {
                  removeStorage(projectKey);
                  setSelected(null);
                }
              }
              closeDialog();
              setProjectsRevision((current) => current + 1);
              refreshReadiness();
            }}
            saved={(saved, icon) => {
              invalidateWorkspaceFiles(saved.id);
              setProjectIcon(saved.id, icon);
              setProjects((current) =>
                current.some((item) => item.id === saved.id)
                  ? current.map((item) => (item.id === saved.id ? saved : item))
                  : [...current, saved],
              );
              select(saved.id);
              closeDialog();
              refreshReadiness();
              showToast("Project saved");
            }}
          />
        </Suspense>
      )}
      {dialog?.kind === "settings" && (
        <PanelBoundary resetKeys={[project?.id, dialog.tab]}>
          <Suspense fallback={null}>
            <Settings
              key={dialog.tab}
              initialTab={dialog.tab}
              initialProvider={dialog.provider}
              projects={projects}
              activeProjectId={project?.id}
              close={closeDialog}
            />
          </Suspense>
        </PanelBoundary>
      )}
      {!project && overlay === "palette" && (
        <Suspense fallback={null}>
          <CommandPalette
            close={() => setOverlay(undefined)}
            items={[
              {
                id: "project",
                group: t("Create"),
                label: t("New project"),
                keywords: "New project",
                run: newProject,
              },
              ...appearance,
              ...settingsCommands(t, openSettings),
              {
                id: "shortcuts",
                group: t("Settings"),
                label: t("Keyboard shortcuts"),
                keys: "?",
                keywords: "Keyboard shortcuts",
                run: () => setOverlay("shortcuts"),
              },
            ]}
          />
        </Suspense>
      )}
      {overlay === "shortcuts" && (
        <Suspense fallback={null}>
          <ShortcutsDialog close={() => setOverlay(undefined)} />
        </Suspense>
      )}
    </>
  );
}
