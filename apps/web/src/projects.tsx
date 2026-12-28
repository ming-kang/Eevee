import {
  deepEqualJson,
  type ProjectEnv,
  type ProjectId,
  type ProjectSummary,
} from "@eevee/protocol";
import { ArrowUp, FolderOpen, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api, deleteProject } from "./api.ts";
import { characters } from "./characters.ts";
import { BroadDirectoryNote, DirectoryBrowser } from "./directory-browser.tsx";
import {
  directoryProblems,
  isBroadDirectory,
  resolveProjectTitle,
} from "./directory-browser-core.ts";
import { EnvEditor } from "./env-editor.tsx";
import { checkFields } from "./form-errors.ts";
import { FieldError, useFormAction } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import { ProjectAssets } from "./project-assets.tsx";
import { type EnvRow, envRowsFromRecord, projectEnvFromRows } from "./project-env.ts";
import { type FolderRow, moveUp, workspaceEdits, workspaceRows } from "./project-workspaces.ts";
import { ConfirmDialog, Dialog, ErrorLine, Loading } from "./ui.tsx";
import { useUnsavedForm } from "./unsaved-forms.tsx";

export function ProjectEditor({
  project,
  icon,
  close,
  saved,
  deleted,
}: {
  project?: ProjectSummary;
  icon?: string;
  close: () => void;
  saved: (project: ProjectSummary, icon: string) => void;
  deleted: (id: ProjectId) => void;
}) {
  const { t } = useI18n();
  const [typedTitle, setTypedTitle] = useState(project?.title);
  const [sharedInstructions, setSharedInstructions] = useState(project?.sharedInstructions ?? "");
  const [selected, setSelected] = useState(icon ?? "eevee");
  const [picking, setPicking] = useState(false);
  const character = characters.find(({ id }) => id === selected) ?? characters[0];
  const nameId = useId();
  const [initial] = useState(() => ({
    rows: workspaceRows(project?.workspaces),
    revision: project?.workspaceRevision ?? 0,
  }));
  const [paths, setPaths] = useState(initial.rows);
  const [nextId, setNextId] = useState(paths.length);
  const projectId = project?.id;
  const [envLoad, setEnvLoad] = useState<"loading" | "ready" | "failed">(
    projectId ? "loading" : "ready",
  );
  const [loadedEnv, setLoadedEnv] = useState<ProjectEnv>({});
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    api.getProject(projectId, controller.signal).then(
      ({ project: detail }) => {
        setLoadedEnv(detail.env ?? {});
        setEnvRows(envRowsFromRecord(detail.env));
        setEnvLoad("ready");
      },
      () => {
        if (!controller.signal.aborted) setEnvLoad("failed");
      },
    );
    return () => controller.abort();
  }, [projectId]);
  const form = useFormAction();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [browsing, setBrowsing] = useState<{ id: number; value: string }>();
  const setPath = (id: number, value: string, choice?: FolderRow["choice"]) => {
    setPaths((current) =>
      current.map((item) => (item.id === id ? { ...item, value, choice } : item)),
    );
    form.clear(`workspace-${id}`);
    if (!project) form.clear("title");
  };
  const { roots, issues } = workspaceEdits(paths);
  const workspaces = roots.map(({ path }) => path);
  const defaultTitle = project ? "" : resolveProjectTitle(undefined, workspaces[0] ?? "");
  const envResult = projectEnvFromRows(envRows);
  const env = envLoad === "ready" && "env" in envResult ? envResult.env : undefined;
  const hasEnv = env !== undefined && Object.keys(env).length > 0;
  useUnsavedForm(
    (typedTitle ?? "") !== (project?.title ?? "") ||
      sharedInstructions !== (project?.sharedInstructions ?? "") ||
      selected !== (icon ?? "eevee") ||
      !deepEqualJson(paths, initial.rows) ||
      (envLoad === "ready" && !(env && deepEqualJson(env, loadedEnv))),
  );
  return (
    <>
      <Dialog
        className="project-dialog"
        title={project ? t("Project settings") : t("New project")}
        onClose={close}
      >
        <form
          {...form.props}
          className="project-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (form.busy) return;
            void form.run(async () => {
              const title = typedTitle?.trim() || defaultTitle;
              checkFields({
                ...Object.fromEntries(
                  Object.entries(issues).map(([field, issue]) => [field, t(issue)]),
                ),
                title:
                  title || (!project && !workspaces.length)
                    ? undefined
                    : t("Project title is required."),
                env:
                  "issue" in envResult
                    ? t(envResult.issue.message, envResult.issue.params)
                    : undefined,
              });
              try {
                const result = project
                  ? await api.updateProject(project.id, {
                      title,
                      workspaces: { revision: initial.revision, roots },
                      sharedInstructions: sharedInstructions || null,
                      ...(env === undefined || deepEqualJson(env, loadedEnv)
                        ? {}
                        : { env: hasEnv ? env : null }),
                    })
                  : await api.createProject({
                      title,
                      workspaces,
                      sharedInstructions,
                      ...(hasEnv ? { env } : {}),
                    });
                saved(result.project, selected);
              } catch (error) {
                const problems = directoryProblems(error);
                checkFields(
                  Object.fromEntries(
                    paths.map(({ id, value }) => [`workspace-${id}`, problems.get(value.trim())]),
                  ),
                );
                throw error;
              }
            });
          }}
        >
          <div className="stack project-form-body">
            <fieldset className="stack">
              <legend>{t("Workspace directories")}</legend>
              {paths.map(({ id, value, original, choice }, index) => (
                <div key={id} className="grid gap-1">
                  <div className="flex items-center gap-2">
                    <input
                      name={`workspace-${id}`}
                      {...form.field(`workspace-${id}`)}
                      aria-label={t("Directory {count}", { count: index + 1 })}
                      value={value}
                      onChange={(event) => setPath(id, event.target.value)}
                      placeholder={t("Absolute path")}
                    />
                    <button
                      type="button"
                      className="icon"
                      aria-label={t("Browse for directory {count}", { count: index + 1 })}
                      onClick={() => setBrowsing({ id, value })}
                    >
                      <FolderOpen />
                    </button>
                    {index > 0 && (
                      <button
                        type="button"
                        className="icon"
                        aria-label={t("Move up")}
                        title={t("Move up")}
                        onClick={() => setPaths(moveUp(paths, index))}
                      >
                        <ArrowUp />
                      </button>
                    )}
                    {paths.length > 1 && (
                      <button
                        type="button"
                        className="icon"
                        aria-label={t("Remove directory {count}", { count: index + 1 })}
                        onClick={() => setPaths(paths.filter((item) => item.id !== id))}
                      >
                        <Trash2 />
                      </button>
                    )}
                  </div>
                  {original && value.trim() && original.path !== value.trim() && (
                    <fieldset className="grid gap-1 text-sm">
                      <legend className="text-xs text-muted wrap-anywhere">
                        {t("Previous folder: {path}", { path: original.path })}
                        <br />
                        {t("New location: {path}", { path: value.trim() })}
                      </legend>
                      {(["move", "replace"] as const).map((option) => (
                        <label key={option} className="flex items-center gap-2">
                          <input
                            type="radio"
                            name={`location-${id}`}
                            value={option}
                            checked={choice === option}
                            onChange={() => setPath(id, value, option)}
                          />
                          {t(
                            option === "move"
                              ? "Same workspace, new location. Keep links and discussions."
                              : "Different workspace. Start without the previous links and discussions.",
                          )}
                        </label>
                      ))}
                    </fieldset>
                  )}
                  <FieldError
                    id={form.errorId(`workspace-${id}`)}
                    message={form.issues[`workspace-${id}`]}
                  />
                  {isBroadDirectory(value) && <BroadDirectoryNote />}
                </div>
              ))}
              <button
                type="button"
                className="button self-start"
                onClick={() => {
                  setPaths([...paths, { id: nextId, value: "" }]);
                  setNextId(nextId + 1);
                }}
              >
                <Plus /> {t("Add directory")}
              </button>
            </fieldset>
            <div className="field">
              <label htmlFor={nameId}>{t("Project name")}</label>
              <div className="project-name-row">
                <button
                  type="button"
                  className="project-character"
                  aria-label={t("Character")}
                  aria-expanded={picking}
                  onClick={() => setPicking(!picking)}
                >
                  {character && <img src={character.avatar} alt="" />}
                </button>
                <input
                  id={nameId}
                  name="projectTitle"
                  {...form.field("title")}
                  value={typedTitle ?? defaultTitle}
                  placeholder={defaultTitle}
                  onChange={(event) => setTypedTitle(event.target.value)}
                  required
                />
              </div>
              <FieldError id={form.errorId("title")} message={form.issues.title} />
              {picking && (
                <fieldset className="project-characters" aria-label={t("Character")}>
                  {characters.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="character"
                      aria-label={item.id}
                      aria-pressed={selected === item.id}
                      onClick={() => {
                        setSelected(item.id);
                        setPicking(false);
                      }}
                    >
                      <img src={item.avatar} alt="" />
                      <img className="character-logo" src={item.logo} alt="" />
                    </button>
                  ))}
                </fieldset>
              )}
            </div>
            <fieldset className="stack">
              <legend>{t("Environment variables")}</legend>
              {envLoad === "loading" && <Loading />}
              {envLoad === "failed" && (
                <ErrorLine
                  message={t("Couldn’t load environment variables. Saving keeps them unchanged.")}
                />
              )}
              {envLoad === "ready" && <EnvEditor rows={envRows} change={setEnvRows} />}
            </fieldset>
            <label>
              {t("Project instructions")}
              <textarea
                name="sharedInstructions"
                rows={6}
                value={sharedInstructions}
                onChange={(event) => setSharedInstructions(event.target.value)}
              />
            </label>
            {project && <ProjectAssets projectId={project.id} />}
            <ErrorLine message={form.error} />
          </div>
          <footer className="project-form-footer">
            {project && (
              <button
                type="button"
                className="button text-[var(--ev-danger)]"
                disabled={form.busy}
                onClick={() => setConfirmDelete(true)}
              >
                {t("Delete project")}
              </button>
            )}
            <button type="submit" className="primary ml-auto" disabled={form.busy}>
              {t(project ? "Save" : "Create project")}
            </button>
          </footer>
        </form>
      </Dialog>
      {project && confirmDelete && (
        <ConfirmDialog
          title={t("Delete “{name}”?", { name: project.title })}
          message={t(
            "This stops running work and permanently deletes conversations, tickets, usage and uploaded files. Workspace files and local references stay on disk.",
          )}
          confirm={t("Delete project")}
          onClose={() => setConfirmDelete(false)}
          onConfirm={async () => {
            await deleteProject(project.id);
            setConfirmDelete(false);
            deleted(project.id);
          }}
        />
      )}
      {browsing && (
        <DirectoryBrowser
          initialPath={browsing.value}
          close={() => setBrowsing(undefined)}
          select={(path) => {
            setPath(browsing.id, path);
            setBrowsing(undefined);
          }}
        />
      )}
    </>
  );
}

export { ProjectAvatar } from "./project-avatar.tsx";
