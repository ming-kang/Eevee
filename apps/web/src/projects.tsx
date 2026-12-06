import type { ProjectSummary } from "@eevee/protocol";
import { FolderOpen, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { api, useAction } from "./api.ts";
import { character, characters } from "./characters.ts";
import { Dialog, ErrorLine } from "./ui.tsx";

export function ProjectEditor({
  project,
  icon,
  close,
  saved,
}: {
  project?: ProjectSummary;
  icon?: string;
  close: () => void;
  saved: (project: ProjectSummary, icon: string) => void;
}) {
  const [title, setTitle] = useState(project?.title ?? "");
  const [memory, setMemory] = useState(project?.memory ?? "");
  const [selected, setSelected] = useState(icon ?? "eevee");
  const [paths, setPaths] = useState(
    (project?.workspaces ?? [""]).map((value, id) => ({ id, value })),
  );
  const [nextId, setNextId] = useState(paths.length);
  const action = useAction();
  const picker = useAction();
  const setPath = (id: number, value: string) =>
    setPaths((current) => current.map((item) => (item.id === id ? { id, value } : item)));
  const workspaces = [...new Set(paths.map(({ value }) => value.trim()).filter(Boolean))];
  return (
    <Dialog title={project ? "Edit project" : "New project"} onClose={close}>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void action.run(async () => {
            const fields = { title: title.trim(), workspaces };
            const result = project
              ? await api.updateProject(project.id, { ...fields, memory: memory || null })
              : await api.createProject({ ...fields, memory });
            saved(result.project, selected);
          });
        }}
      >
        <fieldset className="grid grid-cols-9 gap-1" aria-label="Character">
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
          Project name
          <input value={title} onChange={(event) => setTitle(event.target.value)} required />
        </label>
        <fieldset className="stack">
          <legend>Workspace directories</legend>
          {paths.map(({ id, value }, index) => (
            <div key={id} className="flex items-center gap-2">
              <input
                aria-label={`Directory ${index + 1}`}
                value={value}
                onChange={(event) => setPath(id, event.target.value)}
                placeholder="Absolute path"
              />
              <button
                type="button"
                className="icon"
                aria-label={`Browse for directory ${index + 1}`}
                disabled={picker.busy}
                onClick={() =>
                  void picker.run(async () => {
                    const result = await api.pickDirectory(value ? { initialPath: value } : {});
                    if (result.path) setPath(id, result.path);
                  })
                }
              >
                <FolderOpen />
              </button>
              <button
                type="button"
                className="icon"
                disabled={paths.length === 1}
                aria-label={`Remove directory ${index + 1}`}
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
            <Plus /> Add directory
          </button>
        </fieldset>
        <label>
          Project memory
          <textarea rows={6} value={memory} onChange={(event) => setMemory(event.target.value)} />
        </label>
        <ErrorLine message={action.error || picker.error} />
        <button
          type="submit"
          className="primary self-end"
          disabled={action.busy || !title.trim() || !workspaces.length}
        >
          {project ? "Save project" : "Create project"}
        </button>
      </form>
    </Dialog>
  );
}

export function ProjectAvatar({ icon, logo = false }: { icon?: string; logo?: boolean }) {
  const image = character(icon);
  return image ? (
    <img className="project-avatar" src={logo ? image.logo : image.avatar} alt="" />
  ) : null;
}
