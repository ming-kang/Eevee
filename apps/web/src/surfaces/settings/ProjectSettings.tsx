import type { ProjectDetail, ProjectId } from "@eevee/protocol";
import { Trash2 } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { getRoute, navigate } from "../../router-store.ts";
import { onProjectRemoved } from "../../store/project-removal.ts";
import { forgetProject, useProjects } from "../../store/projects-store.ts";
import { Button, ErrorBanner, Spinner } from "../../ui/index.ts";
import { EnvEditor, WorkspaceFields } from "../../workbench/project-form/index.ts";
import {
  ProjectIconPicker,
  setProjectIcon,
  useProjectIcon,
} from "../../workbench/project-icons.tsx";
import { edits } from "../files/drafts.ts";
import {
  Confirm,
  createEditor,
  SaveControls,
  settingsChanged,
  useEditor,
  useTask,
} from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { ProjectAssets } from "./ProjectAssets.tsx";
import { type ProjectForm, projectChanges, projectConflict, projectForm } from "./project.ts";
import { useProjectLabels } from "./project-labels.ts";

const projectEditor = createEditor<ProjectForm>();
onProjectRemoved((id) => projectEditor.publish(id));

function DeleteProject({
  project,
  onClose,
  refresh,
}: {
  project: ProjectDetail;
  onClose: () => void;
  refresh: () => void;
}) {
  const p = useProjectLabels();
  const t = useLabels();
  const task = useTask();
  const [typed, setTyped] = useState("");
  const { id, title } = project;
  const count = useSyncExternalStore(edits.subscribe, () => edits.list(id).length);
  function remove() {
    if (typed !== title) return;
    const route = getRoute();
    if (route.projectId !== id) return;
    void task.run(async () => {
      const latest = await client.getProject(id);
      if (getRoute() !== route) return;
      if (latest.project.title !== title) throw new Error(t.conflict);
      await client.deleteProject(id);
      forgetProject(id);
      refresh();
      if (getRoute() === route) navigate({ view: "projects" }, { replace: true });
    });
  }
  return (
    <Confirm
      title={p.deleteProject}
      confirm={p.deleteProject}
      onClose={onClose}
      onConfirm={remove}
      danger
      icon={<Trash2 size={15} />}
      busy={task.busy}
      disabled={typed !== title}
      error={task.error}
    >
      <strong>
        {title} · {id}
      </strong>
      <p>{p.deleteWarning}</p>
      {count > 0 && (
        <div className="st-inline st-warning">
          {p.fileCount}
          {count}
          <Button variant="outline" disabled={task.busy} onClick={onClose}>
            {p.back}
          </Button>
        </div>
      )}
      <label className="st-field-label">
        {p.confirm}
        <input
          className="st-field"
          value={typed}
          autoComplete="off"
          disabled={task.busy}
          onChange={(event) => setTyped(event.currentTarget.value)}
        />
      </label>
    </Confirm>
  );
}

function ProjectEditor({
  project,
  detailsLoaded,
  active,
  reload,
  refreshList,
  loading,
}: {
  project: ProjectDetail;
  detailsLoaded: boolean;
  active: boolean;
  reload: () => void;
  refreshList: () => void;
  loading: boolean;
}) {
  const locale = useLocale();
  const t = useLabels();
  const p = useProjectLabels();
  const id = project.id;
  const icon = useProjectIcon(id);
  const editor = useEditor(projectEditor, id, projectForm(project, icon, detailsLoaded), reload);
  const { value, base, busy, change } = editor;
  const [confirm, setConfirm] = useState<"workspaces" | "delete">();
  const { patch, valid, removed, moved } = projectChanges(base, value, locale);
  const impactedKeys = new Set([...removed, ...moved].map((root) => root.key));
  const affected = useSyncExternalStore(
    edits.subscribe,
    () => edits.list(id).filter((file) => impactedKeys.has(file.workspace)).length,
  );
  const canSave = valid && (patch.env === undefined || detailsLoaded) && !loading;
  function save() {
    if (!canSave) return;
    const route = getRoute();
    if (route.projectId !== id) return;
    setConfirm(undefined);
    void editor.save(async () => {
      if (Object.keys(patch).length) {
        const latest = base.variables
          ? (await client.getProject(id)).project
          : (await client.listProjects()).projects.find((item) => item.id === id);
        if (!latest || projectConflict(base, patch, latest)) throw new Error(t.conflict);
        if (edits.list(id).some((file) => impactedKeys.has(file.workspace)))
          throw new Error(p.fileRisk);
        await client.updateProject(id, patch);
        refreshList();
        settingsChanged();
      }
      if (base.icon !== value.icon) setProjectIcon(id, value.icon);
    });
  }
  return (
    <>
      <div className="st-heading st-project-name">
        <h2>{project.title}</h2>
        <span className="st-note">{id}</span>
      </div>
      <fieldset className="st-project-form" disabled={busy}>
        <label className="st-field-label">
          {p.name}
          <input
            className="st-field"
            required
            value={value.title}
            name="projectTitle"
            onChange={(event) => change({ ...value, title: event.currentTarget.value })}
          />
          {!value.title.trim() && <span className="st-warning">{p.required}</span>}
        </label>
        <ProjectIconPicker value={value.icon} onChange={(icon) => change({ ...value, icon })} />
        <WorkspaceFields
          rows={value.rows}
          onChange={(rows) => change({ ...value, rows })}
          disabled={busy}
        />
        {affected > 0 && (
          <p className="st-warning">
            {p.fileRisk} {p.fileCount}
            {affected}
          </p>
        )}
        <label className="st-field-label">
          {p.instructions}
          <textarea
            className="st-field"
            rows={6}
            name="sharedInstructions"
            value={value.instructions}
            onChange={(event) => change({ ...value, instructions: event.currentTarget.value })}
          />
          <span className="st-note">{p.instructionsNote}</span>
        </label>
        {value.variables ? (
          <EnvEditor
            rows={value.variables}
            onChange={(variables) => change({ ...value, variables })}
            disabled={busy || !detailsLoaded}
          />
        ) : (
          detailsLoaded && <p className="st-note">{p.reload}</p>
        )}
      </fieldset>
      <SaveControls
        editor={editor}
        disabled={!canSave || affected > 0}
        onSave={() => (patch.workspaces ? setConfirm("workspaces") : save())}
      />
      <ProjectAssets active={active} projectId={id} />
      <div className="st-inline">
        <Button
          danger
          variant="outline"
          disabled={busy || editor.dirty}
          onClick={() => setConfirm("delete")}
        >
          <Trash2 size={15} />
          {p.deleteProject}
        </Button>
        {editor.dirty && <span className="st-note">{p.saveFirst}</span>}
      </div>
      {confirm === "workspaces" && patch.workspaces && (
        <Confirm
          title={p.workspace}
          confirm={t.save}
          onClose={() => setConfirm(undefined)}
          onConfirm={save}
          disabled={!canSave || affected > 0}
        >
          {moved.length > 0 && (
            <div>
              {p.moved}
              {moved.map((item) => (
                <div key={item.key}>
                  {item.path} →{" "}
                  {patch.workspaces?.roots.find((root) => root.key === item.key)?.path}
                </div>
              ))}
            </div>
          )}
          {removed.length > 0 && (
            <div className="st-warning">
              {p.removed}
              {removed.map((item) => (
                <div key={item.key}>{item.path}</div>
              ))}
            </div>
          )}
          <div>
            {p.roots}
            {patch.workspaces.roots.map((root) => (
              <div key={root.path}>{root.path}</div>
            ))}
          </div>
          {affected > 0 && <p className="st-warning">{p.fileRisk}</p>}
        </Confirm>
      )}
      {confirm === "delete" && (
        <DeleteProject
          project={project}
          refresh={refreshList}
          onClose={() => setConfirm(undefined)}
        />
      )}
    </>
  );
}

export function ProjectSettings({ projectId, active }: { projectId: ProjectId; active: boolean }) {
  const p = useProjectLabels();
  const { projects, refresh } = useProjects();
  const details = useQuery(`settings:${projectId}`, active, (signal) =>
    client.getProject(projectId, signal),
  );
  const project =
    details.data?.project ??
    (details.error ? projects.find((item) => item.id === projectId) : undefined);
  return (
    <>
      {details.error != null && (
        <ErrorBanner
          error={details.error}
          title={project ? p.envError : undefined}
          onRetry={details.refresh}
        />
      )}
      {!project && details.loading && <Spinner />}
      {project && (
        <ProjectEditor
          key={project.id}
          project={project}
          detailsLoaded={!!details.data}
          active={active}
          loading={details.loading}
          reload={details.refresh}
          refreshList={refresh}
        />
      )}
    </>
  );
}
