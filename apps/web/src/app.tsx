import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import type { ProjectSummariesStreamEvent } from "@eevee/protocol/client";
import {
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { projectSlug } from "./address.ts";
import {
  api,
  deletedInThisWindow,
  invalidateWorkspaceFiles,
  isRetiredProject,
  retireProject,
  useQuery,
  useStream,
} from "./api.ts";
import { THEME_PRESET_LABELS } from "./appearance.tsx";
import {
  type AttentionEvent,
  attentionBadge,
  attentionChannel,
  attentionEvents,
  attentionTitle,
  notificationsEnabled,
  notifyAttention,
} from "./attention.ts";
import { useAttentionIcon } from "./attention-icon.ts";
import type { BoardSelection } from "./board.ts";
import { openTabsKey, parseOpenTabs, rememberedPlace } from "./document-tabs.ts";
import { useStrayDropGuard } from "./file-drop.ts";
import { CommandPalette, ShortcutsDialog } from "./global-commands.tsx";
import { type Command, settingsCommands } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { navigation, useVisit } from "./navigation.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { routerPlace, START } from "./place.ts";
import { type ProjectActivity, updateProjectActivity } from "./project-activity.ts";
import { cleanupProjectClientState, getProjectIcon, setProjectIcon } from "./project-client.ts";
import { refreshReadiness, useReadiness } from "./readiness.tsx";
import { REPLY_READS_KEY, replyReads } from "./reply-reads.ts";
import type { SettingsSection } from "./settings.tsx";
import { readStorage, removeStorage, writeStorage } from "./storage.ts";
import { THEME_PRESETS, useTheme } from "./theme.ts";
import { showError, showToast } from "./toast.tsx";
import { leaveForms, UnsavedFormsGuard } from "./unsaved-forms.tsx";
import { Welcome } from "./welcome.tsx";
import { type Overlay, Workbench } from "./workbench.tsx";

const ProjectEditor = lazyPart(() =>
  import("./projects.tsx").then((m) => ({ default: m.ProjectEditor })),
);
const Settings = lazyPart(() => import("./settings.tsx").then((m) => ({ default: m.Settings })));

const projectKey = "eevee:selected-project";

const rememberedProject = ({ id, workspaces }: ProjectSummary) =>
  rememberedPlace(parseOpenTabs(readStorage(openTabsKey(id))), workspaces);

type AppDialog =
  | { kind: "new" }
  | { kind: "project"; id: ProjectId }
  | { kind: "settings"; tab: SettingsSection; target?: string };

const connectProjectSummaries = (signal: AbortSignal) => api.streamProjectSummaries({ signal });

export function App() {
  const { t, locale, setLocale } = useI18n();
  useStrayDropGuard();
  const { setPreference, setPreset } = useTheme();
  const attention = useReadiness();
  const [projectsRevision, setProjectsRevision] = useState(0);
  const loaded = useQuery(api.listProjects, projectsRevision);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const previousProjectList = useRef<readonly ProjectSummary[]>([]);
  const shownProjects = useRef<readonly ProjectSummary[]>([]);
  const announcedRemovals = useRef<ReadonlySet<string>>(new Set());
  const [activity, setActivity] = useState<ProjectActivity>({});
  useStream(
    connectProjectSummaries,
    useCallback((event: ProjectSummariesStreamEvent) => {
      if (event.type === "snapshot") {
        const known = new Set<string>(shownProjects.current.map(({ id }) => id));
        const ids = Object.keys(event.summaries);
        if (known.size && (ids.length !== known.size || ids.some((id) => !known.has(id))))
          setProjectsRevision((current) => current + 1);
      } else if (event.type === "removed") {
        cleanupProjectClientState(event.projectId);
        setProjects((current) => current.filter(({ id }) => id !== event.projectId));
      }
      setActivity((current) => updateProjectActivity(current, event));
      return undefined;
    }, []),
  );
  const shownActivity = useRef(activity);
  shownActivity.current = activity;
  const visit = useVisit();
  const listed = projects.length > 0;
  const project = projects.find(({ id }) => projectSlug(id) === visit.project);
  useLayoutEffect(() => {
    const ids = new Set(projects.map(({ id }) => id));
    const gone = shownProjects.current.filter(({ id }) => !ids.has(id));
    shownProjects.current = projects;
    announcedRemovals.current = new Set(gone.map(({ id }) => projectSlug(id)));
    for (const { id, title } of gone)
      if (!deletedInThisWindow(id)) showToast("“{message}” was deleted elsewhere.", title);
  }, [projects]);
  useLayoutEffect(() => {
    const announced = announcedRemovals.current;
    announcedRemovals.current = new Set();
    if (visit.lost) {
      showError("This link leads nowhere", "");
      navigation.update({});
      return;
    }
    if (!listed || project) return;
    if (visit.project && !announced.has(visit.project))
      showError("This project no longer exists", "");
    const last = readStorage(projectKey);
    const next = projects.find(({ id }) => id === last) ?? projects[0];
    if (next) navigation.leave(rememberedProject(next), { project: projectSlug(next.id) });
  }, [listed, project, projects, visit]);
  const [composerFocus, setComposerFocus] = useState<ProjectId>();
  useEffect(() => {
    if (!composerFocus) return;
    setComposerFocus(undefined);
    document.getElementById("routerMessage")?.focus();
  }, [composerFocus]);
  useEffect(() => replyReads.adopt(activity), [activity]);
  useEffect(() => {
    const reload = ({ key }: StorageEvent) => {
      if (key === REPLY_READS_KEY) replyReads.reload();
    };
    window.addEventListener("storage", reload);
    return () => window.removeEventListener("storage", reload);
  }, []);
  useAttentionIcon(attentionBadge(activity) > 0);
  const announce = useEffectEvent((event: AttentionEvent) => {
    const { projectId } = event;
    const channel = attentionChannel(event, {
      focused: document.hasFocus(),
      activeId: project?.id,
      notifications: notificationsEnabled(),
    });
    if (!channel) return;
    const title = projects.find(({ id }) => id === projectId)?.title ?? "Eevee";
    const question = event.kind === "question" ? event.question : undefined;
    const open = () => {
      const here = projectSlug(projectId) === navigation.current.project;
      navigation.go(
        {
          ...(here ? routerPlace(navigation.current.place) : START),
          ...(question && { message: { kind: "question", id: question.id } }),
        },
        projectSlug(projectId),
      );
    };
    if (channel === "toast") {
      showToast(
        event.kind === "question"
          ? "“{message}” has a question for you"
          : "The Router failed in “{message}”",
        title,
        { action: { label: "Open", run: open } },
      );
      return;
    }
    const body =
      event.kind === "question"
        ? event.count > 1 || !question
          ? [t("{count} new questions", { count: event.count }), question?.text]
              .filter(Boolean)
              .join("\n")
          : t("Question: {text}", { text: question.text })
        : event.kind === "router-failed"
          ? t("The Router hit an error and stopped.")
          : (event.text ?? t("The Router replied"));
    notifyAttention(title, body, `${event.kind}:${projectId}`, open);
  });
  const previousActivity = useRef<ProjectActivity>({});
  useEffect(() => {
    const events = attentionEvents(previousActivity.current, activity);
    previousActivity.current = activity;
    for (const event of events) announce(event);
  }, [activity]);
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
  const editingProject =
    dialog?.kind === "project" ? projects.find(({ id }) => id === dialog.id) : undefined;
  const closeDialog = useCallback(() => setDialog(undefined), []);
  const editedProjectGone = dialog?.kind === "project" && !editingProject;
  useEffect(() => {
    if (editedProjectGone) closeDialog();
  }, [editedProjectGone, closeDialog]);
  const openSettings = useCallback(
    (tab: SettingsSection = "general", target?: string) =>
      setDialog({ kind: "settings", tab, target }),
    [],
  );
  const newProject = useCallback(() => setDialog({ kind: "new" }), []);
  const activeProjectId = project?.id;
  useEffect(() => {
    if (activeProjectId) writeStorage(projectKey, activeProjectId);
    else document.title = attentionTitle(0);
  }, [activeProjectId]);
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
        leaveForms(() =>
          setDialog((current) =>
            current?.kind === "settings" ? undefined : { kind: "settings", tab: "general" },
          ),
        );
      } else if (
        mod &&
        !event.altKey &&
        event.shiftKey &&
        (key === "," || key === "<" || event.code === "Comma") &&
        activeProjectId
      ) {
        event.preventDefault();
        leaveForms(() =>
          setDialog((current) =>
            current?.kind === "project" && current.id === activeProjectId
              ? undefined
              : { kind: "project", id: activeProjectId },
          ),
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
      showError("Quoted source is unavailable", id);
      return;
    }
    const slug = projectSlug(id);
    if (selection) navigation.go({ selection, surface: "inspector" }, slug);
    else if (slug !== navigation.current.project) {
      const target = shownProjects.current.find((item) => item.id === id);
      const asked = shownActivity.current[id]?.pendingQuestionCount;
      navigation.go(target && !asked ? rememberedProject(target) : START, slug);
    }
  }, []);
  function saveProject(saved: ProjectSummary, icon: string) {
    const created = !projects.some(({ id }) => id === saved.id);
    invalidateWorkspaceFiles(saved.id);
    setProjectIcon(saved.id, icon);
    flushSync(() =>
      setProjects((current) =>
        current.some((item) => item.id === saved.id)
          ? current.map((item) => (item.id === saved.id ? saved : item))
          : [...current, saved],
      ),
    );
    select(saved.id);
    closeDialog();
    refreshReadiness();
    showToast("Project saved");
    if (created) setComposerFocus(saved.id);
  }
  return (
    <>
      {project ? (
        <Workbench
          key={project.id}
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
        <Welcome
          ready={!!loaded.data && loaded.data.projects.every(({ id }) => isRetiredProject(id))}
          error={loaded.error}
          retry={() => setProjectsRevision((current) => current + 1)}
          covered={dialog !== undefined || overlay !== undefined}
          openSettings={openSettings}
          created={saveProject}
        />
      )}
      {(dialog?.kind === "new" || editingProject) && (
        <PanelBoundary
          dialog={{
            title: t(editingProject ? "Project settings" : "New project"),
            close: closeDialog,
          }}
        >
          <Suspense fallback={null}>
            <ProjectEditor
              key={`project-editor:${editingProject?.id ?? "new"}`}
              project={editingProject}
              icon={editingProject ? getProjectIcon(editingProject.id) : undefined}
              close={() => leaveForms(closeDialog)}
              deleted={(id) => {
                const index = projects.findIndex((item) => item.id === id);
                const adjacent = projects[index + 1] ?? projects[index - 1];
                setProjects((current) => current.filter((item) => item.id !== id));
                cleanupProjectClientState(id);
                if (project?.id === id) {
                  if (adjacent) navigation.leave(START, { project: projectSlug(adjacent.id) });
                  else {
                    removeStorage(projectKey);
                    navigation.reset();
                  }
                }
                closeDialog();
                setProjectsRevision((current) => current + 1);
                refreshReadiness();
              }}
              saved={saveProject}
            />
          </Suspense>
        </PanelBoundary>
      )}
      {dialog?.kind === "settings" && (
        <PanelBoundary
          resetKeys={[project?.id, dialog.tab]}
          dialog={{ title: t("Settings"), close: closeDialog }}
        >
          <Suspense fallback={null}>
            <Settings
              key={dialog.tab}
              initialTab={dialog.tab}
              initialTarget={dialog.target}
              problems={attention?.problems}
              editProject={(id) => leaveForms(() => editProject(id))}
              projects={projects}
              activeProjectId={project?.id}
              close={() => leaveForms(closeDialog)}
            />
          </Suspense>
        </PanelBoundary>
      )}
      {!project && overlay === "palette" && (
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
      )}
      <UnsavedFormsGuard />
      {overlay === "shortcuts" && <ShortcutsDialog close={() => setOverlay(undefined)} />}
    </>
  );
}
