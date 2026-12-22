import {
  deepEqualJson,
  type ProjectEnv,
  type ProjectId,
  type ProjectSummary,
} from "@eevee/protocol";
import { FolderOpen, Plus, Trash2 } from "lucide-react";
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
import { type EnvRow, envRowsFromRecord, projectEnvFromRows } from "./project-env.ts";
import { ConfirmDialog, Dialog, ErrorLine } from "./ui.tsx";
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
  const [routerInstructions, setRouterInstructions] = useState(project?.routerInstructions ?? "");
  const [selected, setSelected] = useState(icon ?? "eevee");
  const [picking, setPicking] = useState(false);
  const character = characters.find(({ id }) => id === selected) ?? characters[0];
  const nameId = useId();
  const routerNoteId = useId();
  const [paths, setPaths] = useState(
    (project?.workspaces ?? [""]).map((value, id) => ({ id, value })),
  );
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
  const setPath = (id: number, value: string) => {
    setPaths((current) => current.map((item) => (item.id === id ? { id, value } : item)));
    form.clear(`workspace-${id}`);
    if (!project) form.clear("title");
  };
  const workspaces = [...new Set(paths.map(({ value }) => value.trim()).filter(Boolean))];
  const defaultTitle = project ? "" : resolveProjectTitle(undefined, workspaces[0] ?? "");
  const envResult = projectEnvFromRows(envRows);
  const env = envLoad === "ready" && "env" in envResult ? envResult.env : undefined;
  const hasEnv = env !== undefined && Object.keys(env).length > 0;
  useUnsavedForm(
    (typedTitle ?? "") !== (project?.title ?? "") ||
      sharedInstructions !== (project?.sharedInstructions ?? "") ||
      routerInstructions !== (project?.routerInstructions ?? "") ||
      selected !== (icon ?? "eevee") ||
      !deepEqualJson(
        paths.map(({ value }) => value),
        project?.workspaces ?? [""],
      ) ||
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
                [`workspace-${paths[0]?.id}`]: workspaces.length
                  ? undefined
                  : t("Choose a directory."),
                title:
                  title || (!project && !workspaces.length)
                    ? undefined
                    : t("Project title is required."),
                env:
                  "issue" in envResult
                    ? t(envResult.issue.message, envResult.issue.params)
                    : undefined,
              });
              const fields = { title, workspaces };
              try {
                const result = project
                  ? await api.updateProject(project.id, {
                      ...fields,
                      sharedInstructions: sharedInstructions || null,
                      routerInstructions: routerInstructions.trim() ? routerInstructions : null,
                      ...(env === undefined || deepEqualJson(env, loadedEnv)
                        ? {}
                        : { env: hasEnv ? env : null }),
                    })
                  : await api.createProject({
                      ...fields,
                      sharedInstructions,
                      ...(routerInstructions.trim() && { routerInstructions }),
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
              {paths.map(({ id, value }, index) => (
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
              {envLoad === "loading" && (
                <p className="text-sm text-muted" role="status">
                  {t("Loading environment variables…")}
                </p>
              )}
              {envLoad === "failed" && (
                <ErrorLine
                  message={t("Couldn't load environment variables. Saving keeps them unchanged.")}
                />
              )}
              {envLoad === "ready" && <EnvEditor rows={envRows} change={setEnvRows} />}
            </fieldset>
            <label>
              {t("Shared project instructions")}
              <textarea
                name="sharedInstructions"
                rows={6}
                value={sharedInstructions}
                onChange={(event) => setSharedInstructions(event.target.value)}
              />
            </label>
            <label>
              {t("Router instructions")}
              <textarea
                name="routerInstructions"
                rows={4}
                aria-describedby={routerNoteId}
                value={routerInstructions}
                onChange={(event) => setRouterInstructions(event.target.value)}
              />
            </label>
            <p id={routerNoteId} className="-mt-2 text-xs text-muted">
              {t(
                "Only the Router follows these. They replace the Router instructions in Settings for this project.",
              )}
            </p>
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
              {t(project ? "Save project" : "Create project")}
            </button>
          </footer>
        </form>
      </Dialog>
      {project && confirmDelete && (
        <ConfirmDialog
          title={t("Delete “{name}”?", { name: project.title })}
          message={t(
            "Its conversation, tickets, reports and usage are deleted from Eevee, and any running work stops. The files in your directories stay as they are. This can’t be undone.",
          )}
          confirm={t("Delete project")}
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false);
            void form.run(async () => {
              await deleteProject(project.id);
              deleted(project.id);
            });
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
