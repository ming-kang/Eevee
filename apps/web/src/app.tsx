import { deepEqualJson, type ProjectId, type ProjectSummary } from "@eevee/protocol";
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
import { openTabsKey, parseSavedTabs, rememberedPlace } from "./document-tabs.ts";
import { useStrayDropGuard } from "./file-drop.ts";
import { CommandPalette, ShortcutsDialog } from "./global-commands.tsx";
import { type Command, settingsCommands } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import { navigation, useVisit } from "./navigation.ts";
import { onboardingPhase } from "./onboarding-core.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { chatPlace, START, ticketPlace } from "./place.ts";
import { type ProjectActivity, updateProjectActivity } from "./project-activity.ts";
import { cleanupProjectClientState, getProjectIcon, setProjectIcon } from "./project-client.ts";
import { refreshProjects, setShownProjects, useProjectsRevision } from "./project-list-refresh.ts";
import { refreshReadiness, useReadiness } from "./readiness.tsx";
import { REPLY_READS_KEY, replyReads } from "./reply-reads.ts";
import type { SettingsSection } from "./settings.tsx";
import { runShortcut } from "./shortcuts.ts";
import { readStorage, removeStorage, writeStorage } from "./storage.ts";
import { THEME_PRESETS, useTheme } from "./theme.ts";
import { showError, showToast } from "./toast.ts";
import { leaveForms, UnsavedFormsGuard } from "./unsaved-forms.tsx";
import { Welcome } from "./welcome.tsx";
import { type Overlay, Workbench } from "./workbench.tsx";

const ProjectEditor = lazyPart(() =>
  import("./projects.tsx").then((m) => ({ default: m.ProjectEditor })),
);
const Settings = lazyPart(() => import("./settings.tsx").then((m) => ({ default: m.Settings })));

const projectKey = "eevee:selected-project";
const unreadableWarning =
  "Some projects couldn’t be read. They haven’t been deleted. Back up the Eevee data folder and check the Engine log.";

const rememberedProject = ({ id, workspaces }: ProjectSummary) =>
  rememberedPlace(parseSavedTabs(readStorage(openTabsKey(id))), workspaces);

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
  const loaded = useQuery(api.listProjects, useProjectsRevision());
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const unreadable = loaded.data?.unreadable;
  const skipped = unreadable?.join(",");
  useEffect(() => {
    if (skipped) showError(unreadableWarning);
  }, [skipped]);
  const previousProjectList = useRef<readonly ProjectSummary[]>([]);
  const shownProjects = useRef<readonly ProjectSummary[]>([]);
  const announcedRemovals = useRef<ReadonlySet<string>>(new Set());
  const [activity, setActivity] = useState<ProjectActivity>({});
  useStream(
    connectProjectSummaries,
    useCallback((event: ProjectSummariesStreamEvent) => {
      if (event.type === "snapshot") {
        refreshProjects();
      } else if (event.type === "updated") {
        refreshProjects();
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
    const gone = shownProjects.current.filter(
      ({ id }) => !ids.has(id) && !unreadable?.includes(id),
    );
    shownProjects.current = projects;
    setShownProjects(projects);
    announcedRemovals.current = new Set(gone.map(({ id }) => projectSlug(id)));
    for (const { id, title } of gone)
      if (!deletedInThisWindow(id)) showToast("“{message}” was deleted elsewhere.", title);
  }, [projects, unreadable]);
  useLayoutEffect(() => {
    const announced = announcedRemovals.current;
    announcedRemovals.current = new Set();
    if (visit.lost) {
      showError("This link leads nowhere", "");
      navigation.update({});
      return;
    }
    if (!listed || project) return;
    if (
      visit.project &&
      !announced.has(visit.project) &&
      !unreadable?.some((id) => projectSlug(id) === visit.project)
    )
      showError("This project no longer exists", "");
    const last = readStorage(projectKey);
    const next = projects.find(({ id }) => id === last) ?? projects[0];
    if (next) navigation.leave(rememberedProject(next), { project: projectSlug(next.id) });
  }, [listed, project, projects, visit, unreadable]);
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
        chatPlace(
          here ? navigation.current.place : START,
          question && { kind: "question", id: question.id },
        ),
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
    const ids = new Set([...next.map(({ id }) => id), ...loaded.data.unreadable]);
    for (const { id } of previousProjectList.current) {
      if (!ids.has(id)) retireProject(id);
    }
    previousProjectList.current = next;
    const shown = new Map(shownProjects.current.map((item) => [item.id, item]));
    for (const { id, workspaces } of next) {
      if (!deepEqualJson(shown.get(id)?.workspaces ?? workspaces, workspaces))
        invalidateWorkspaceFiles(id);
    }
    setProjects(
      next.flatMap((item) => {
        if (isRetiredProject(item.id)) return [];
        const current = shown.get(item.id);
        return [current && deepEqualJson(current, item) ? current : item];
      }),
    );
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
        label: t(THEME_PRESET_LABELS[id]),
        keywords: `switch theme ${THEME_PRESET_LABELS[id]} 切换 主题`,
        run: () => setPreset(id),
      })),
      {
        id: "scheme-light",
        group: t("Appearance"),
        label: t("Light"),
        keywords: "switch theme light mode color scheme 切换 主题",
        run: () => setPreference("light"),
      },
      {
        id: "scheme-dark",
        group: t("Appearance"),
        label: t("Dark"),
        keywords: "switch theme dark mode color scheme 切换 主题",
        run: () => setPreference("dark"),
      },
      {
        id: "scheme-system",
        group: t("Appearance"),
        label: t("System"),
        keywords: "switch theme system auto color scheme 切换 主题",
        run: () => setPreference("system"),
      },
      {
        id: "locale",
        group: t("Appearance"),
        label: nextLocale === "en" ? "English" : "中文",
        keywords: "switch language 切换 语言 中文 English",
        run: () => setLocale(nextLocale),
      },
    ];
  }, [overlay, locale, t, setPreset, setPreference, setLocale]);
  useEffect(() => {
    const toggle = (name: "palette" | "quick-open") => () =>
      setOverlay((current) => (current === name ? undefined : name));
    function shortcut(event: KeyboardEvent) {
      if (event.keyCode === 229) return;
      const typing =
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest("input, textarea, select"));
      runShortcut(event, {
        palette: toggle("palette"),
        quickOpen: !!activeProjectId && toggle("quick-open"),
        settings: () =>
          leaveForms(() =>
            setDialog((current) =>
              current?.kind === "settings" ? undefined : { kind: "settings", tab: "general" },
            ),
          ),
        projectSettings:
          !!activeProjectId &&
          (() =>
            leaveForms(() =>
              setDialog((current) =>
                current?.kind === "project" && current.id === activeProjectId
                  ? undefined
                  : { kind: "project", id: activeProjectId },
              ),
            )),
        shortcuts: !typing && (() => setOverlay("shortcuts")),
      });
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
    if (selection) navigation.go(ticketPlace(selection), slug);
    else if (slug !== navigation.current.project) {
      const target = shownProjects.current.find((item) => item.id === id);
      const asked = shownActivity.current[id]?.pendingQuestionCount;
      const place = target ? rememberedProject(target) : START;
      navigation.go(asked ? { ...place, ...chatPlace(place) } : place, slug);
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
    if (created) {
      navigation.update({ surface: "chat" });
      setComposerFocus(saved.id);
    }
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
          phase={onboardingPhase(
            loaded.data?.projects.some(({ id }) => !isRetiredProject(id)),
            visit.project || (loaded.data ? null : readStorage(projectKey)),
          )}
          error={
            loaded.error ??
            (skipped && !loaded.data?.projects.length
              ? { text: unreadableWarning, detail: unreadable?.join("\n") }
              : undefined)
          }
          retry={() => refreshProjects()}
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
                refreshProjects();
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
              shortcut: "shortcuts",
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
