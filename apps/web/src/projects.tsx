import {
  deepEqualJson,
  type ProjectEnv,
  type ProjectId,
  type ProjectSummary,
} from "@eevee/protocol";
import { FolderOpen, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api, deleteProject, useAction } from "./api.ts";
import { characters } from "./characters.ts";
import { DirectoryBrowser } from "./directory-browser.tsx";
import { useI18n } from "./i18n.tsx";
import { type EnvRow, envRowsFromRecord, projectEnvFromRows } from "./project-env.ts";
import { Dialog, ErrorLine } from "./ui.tsx";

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
  const [title, setTitle] = useState(project?.title ?? "");
  const [sharedInstructions, setSharedInstructions] = useState(project?.sharedInstructions ?? "");
  const [selected, setSelected] = useState(icon ?? "eevee");
  const [picking, setPicking] = useState(false);
  const character = characters.find(({ id }) => id === selected) ?? characters[0];
  const nameId = useId();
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
  const [nextEnvId, setNextEnvId] = useState(0);
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    api.getProject(projectId, controller.signal).then(
      ({ project: detail }) => {
        const rows = envRowsFromRecord(detail.env);
        setLoadedEnv(detail.env ?? {});
        setEnvRows(rows);
        setNextEnvId(rows.length);
        setEnvLoad("ready");
      },
      () => {
        if (!controller.signal.aborted) setEnvLoad("failed");
      },
    );
    return () => controller.abort();
  }, [projectId]);
  const action = useAction();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [browsing, setBrowsing] = useState<{ id: number; value: string }>();
  const setPath = (id: number, value: string) =>
    setPaths((current) => current.map((item) => (item.id === id ? { id, value } : item)));
  const workspaces = [...new Set(paths.map(({ value }) => value.trim()).filter(Boolean))];
  const setEnvRow = (id: number, patch: Partial<EnvRow>) =>
    setEnvRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  const envResult = projectEnvFromRows(envRows);
  const envIssue = "issue" in envResult ? envResult.issue : undefined;
  const env = envLoad === "ready" && "env" in envResult ? envResult.env : undefined;
  const hasEnv = env !== undefined && Object.keys(env).length > 0;
  return (
    <>
      <Dialog
        className="project-dialog"
        title={project ? t("Project settings") : t("New project")}
        onClose={close}
      >
        <form
          className="project-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (confirmDelete || action.busy) return;
            void action.run(async () => {
              if (!title.trim()) throw new Error(t("Project title is required."));
              const fields = { title: title.trim(), workspaces };
              const result = project
                ? await api.updateProject(project.id, {
                    ...fields,
                    sharedInstructions: sharedInstructions || null,
                    ...(env === undefined || deepEqualJson(env, loadedEnv)
                      ? {}
                      : { env: hasEnv ? env : null }),
                  })
                : await api.createProject({
                    ...fields,
                    sharedInstructions,
                    ...(hasEnv ? { env } : {}),
                  });
              saved(result.project, selected);
            });
          }}
        >
          <div className="stack project-form-body">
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
                  data-autofocus={!project || undefined}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  required
                />
              </div>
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
              <legend>{t("Workspace directories")}</legend>
              {paths.map(({ id, value }, index) => (
                <div key={id} className="flex items-center gap-2">
                  <input
                    name={`workspace-${id}`}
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
              {envLoad === "ready" && (
                <>
                  {envRows.map(({ id, name, value }, index) => (
                    <div key={id} className="flex items-center gap-2">
                      <input
                        name={`env-name-${id}`}
                        aria-label={t("Variable name {count}", { count: index + 1 })}
                        aria-invalid={envIssue?.rowId === id || undefined}
                        className="font-mono"
                        value={name}
                        onChange={(event) => setEnvRow(id, { name: event.target.value })}
                        placeholder={t("Name")}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <input
                        name={`env-value-${id}`}
                        aria-label={t("Variable value {count}", { count: index + 1 })}
                        className="font-mono"
                        value={value}
                        onChange={(event) => setEnvRow(id, { value: event.target.value })}
                        placeholder={t("Value")}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <button
                        type="button"
                        className="icon"
                        aria-label={
                          name.trim()
                            ? t("Remove environment variable {name}", { name: name.trim() })
                            : t("Remove variable {count}", { count: index + 1 })
                        }
                        onClick={() => setEnvRows(envRows.filter((row) => row.id !== id))}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  ))}
                  <ErrorLine message={envIssue && t(envIssue.message, envIssue.params)} />
                  <button
                    type="button"
                    className="button self-start"
                    onClick={() => {
                      setEnvRows([...envRows, { id: nextEnvId, name: "", value: "" }]);
                      setNextEnvId(nextEnvId + 1);
                    }}
                  >
                    <Plus /> {t("Add variable")}
                  </button>
                </>
              )}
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
            <ErrorLine message={action.error} />
          </div>
          <footer className="project-form-footer">
            {project && (
              <>
                <button
                  type="button"
                  className="button text-[var(--ev-danger)]"
                  disabled={action.busy}
                  onClick={() => {
                    if (!confirmDelete) {
                      setConfirmDelete(true);
                      return;
                    }
                    void action.run(async () => {
                      await deleteProject(project.id);
                      deleted(project.id);
                    });
                  }}
                >
                  {t(confirmDelete ? "Confirm delete" : "Delete project")}
                </button>
                {confirmDelete && (
                  <button
                    type="button"
                    className="button"
                    disabled={action.busy}
                    onClick={() => setConfirmDelete(false)}
                  >
                    {t("Cancel")}
                  </button>
                )}
              </>
            )}
            <button
              type="submit"
              className="primary ml-auto"
              disabled={
                action.busy || confirmDelete || !workspaces.length || envIssue !== undefined
              }
            >
              {t(project ? "Save project" : "Create project")}
            </button>
          </footer>
        </form>
      </Dialog>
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
