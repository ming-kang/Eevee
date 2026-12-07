import type { ProjectSummary } from "@eevee/protocol";
import { FolderOpen, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { api, useAction } from "./api.ts";
import { character, characters } from "./characters.ts";
import { DirectoryBrowser } from "./directory-browser.tsx";
import { useI18n } from "./i18n.tsx";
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
  deleted: (id: string) => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState(project?.title ?? "");
  const [memory, setMemory] = useState(project?.memory ?? "");
  const [selected, setSelected] = useState(icon ?? "eevee");
  const [paths, setPaths] = useState(
    (project?.workspaces ?? [""]).map((value, id) => ({ id, value })),
  );
  const [nextId, setNextId] = useState(paths.length);
  const action = useAction();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [browsing, setBrowsing] = useState<{ id: number; value: string }>();
  const setPath = (id: number, value: string) =>
    setPaths((current) => current.map((item) => (item.id === id ? { id, value } : item)));
  const workspaces = [...new Set(paths.map(({ value }) => value.trim()).filter(Boolean))];
  return (
    <>
      <Dialog title={project ? t("Edit project") : t("New project")} onClose={close}>
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (confirmDelete || action.busy) return;
            void action.run(async () => {
              const fields = { title: title.trim(), workspaces };
              const result = project
                ? await api.updateProject(project.id, { ...fields, memory: memory || null })
                : await api.createProject({ ...fields, memory });
              saved(result.project, selected);
            });
          }}
        >
          <fieldset className="grid grid-cols-9 gap-1" aria-label={t("Character")}>
            {characters.map((item) => (
              <button
                key={item.id}
                type="button"
                className="character"
                aria-label={item.id}
                aria-pressed={selected === item.id}
                onClick={() => setSelected(item.id)}
              >
                <img src={item.avatar} alt="" />
                <img className="character-logo" src={item.logo} alt="" />
              </button>
            ))}
          </fieldset>
          <label>
            {t("Project name")}
            <input
              name="projectTitle"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              required
            />
          </label>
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
                <button
                  type="button"
                  className="icon"
                  disabled={paths.length === 1}
                  aria-label={t("Remove directory {count}", { count: index + 1 })}
                  onClick={() => setPaths(paths.filter((item) => item.id !== id))}
                >
                  <Trash2 />
                </button>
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
          <label>
            {t("Project memory")}
            <textarea
              name="projectMemory"
              rows={6}
              value={memory}
              onChange={(event) => setMemory(event.target.value)}
            />
          </label>
          <ErrorLine message={action.error} />
          <div className="flex min-h-8 flex-wrap items-center gap-2">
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
                      await api.deleteProject(project.id);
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
              disabled={action.busy || confirmDelete || !title.trim() || !workspaces.length}
            >
              {t(project ? "Save project" : "Create project")}
            </button>
          </div>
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

export function ProjectAvatar({ icon, logo = false }: { icon?: string; logo?: boolean }) {
  const image = character(icon);
  return image ? (
    <img className="project-avatar" src={logo ? image.logo : image.avatar} alt="" />
  ) : null;
}
