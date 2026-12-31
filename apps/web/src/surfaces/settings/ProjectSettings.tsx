import type { ProjectDetail, ProjectId, UpdateProjectRequest } from "@eevee/protocol";
import { Folder, Pencil, Plus, Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { projectFilesPresentPath } from "../../lib/errors.ts";
import { useQuery } from "../../lib/use-query.ts";
import { runAction } from "../../lib/workbench-actions.ts";
import { WORK_ROOT_KEY } from "../../lib/workspace-labels.ts";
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
import { revealFile } from "../files/workspace.ts";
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
import { ProjectBasics } from "./ProjectBasics.tsx";
import { type ProjectForm, projectChanges, projectConflict, projectForm } from "./project.ts";
import { useProjectLabels } from "./project-labels.ts";
import { UsagePanel } from "./UsagePanel.tsx";
import "./project.css";

const workspaceEditor = createEditor<ProjectForm>();
const advancedEditor = createEditor<ProjectForm>();
onProjectRemoved((id) => {
  workspaceEditor.publish(id);
  advancedEditor.publish(id);
});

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
  const filesPath = projectFilesPresentPath(task.error);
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
      error={filesPath === undefined ? task.error : undefined}
    >
      <strong>
        {title} · {id}
      </strong>
      <p>{p.deleteWarning}</p>
      {filesPath !== undefined && (
        <div className="st-warning" role="alert">
          <div>{p.deleteFilesPresent}</div>
          <div>
            <bdi>{filesPath || project.workDir}</bdi>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={task.busy}
            onClick={() => {
              onClose();
              runAction("show-sidebar");
              revealFile({ projectId: id, workspace: WORK_ROOT_KEY, path: "", directory: true });
            }}
          >
            {p.showProjectFiles}
          </Button>
        </div>
      )}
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

function WorkspaceList({
  editor,
  disabled,
  save,
}: {
  editor: ReturnType<typeof useEditor<ProjectForm>>;
  disabled: boolean;
  save: () => void;
}) {
  const p = useProjectLabels();
  const t = useLabels();
  const { value, change, busy, dirty } = editor;
  const [editing, setEditing] = useState(false);
  const focusRow = useRef<number | undefined>(undefined);
  const section = useRef<HTMLElement>(null);
  const expanded = editing || dirty;
  useLayoutEffect(() => {
    if (!expanded || focusRow.current === undefined) return;
    const inputs = section.current?.querySelectorAll<HTMLInputElement>(".wb-fields-row input");
    inputs?.[focusRow.current]?.focus();
    focusRow.current = undefined;
  }, [expanded]);
  return (
    <section className="st-project-section" ref={section}>
      <div className="st-workspace-head">
        <h2>{p.directories}</h2>
        {!expanded && (
          <Button
            variant="outline"
            disabled={disabled}
            onClick={() => {
              focusRow.current = value.rows.length;
              const nextId = Math.max(-1, ...value.rows.map((row) => row.id)) + 1;
              change({ ...value, rows: [...value.rows, { id: nextId, value: "" }] });
            }}
          >
            <Plus size={14} />
            {p.add}
          </Button>
        )}
        {expanded && !dirty && <Button onClick={() => setEditing(false)}>{t.cancel}</Button>}
      </div>
      {expanded ? (
        <WorkspaceFields
          rows={value.rows}
          onChange={(rows) => {
            setEditing(true);
            change({ ...value, rows });
          }}
          disabled={busy}
        />
      ) : value.rows.length ? (
        value.rows.map((row, index) => (
          <div className="st-workspace" key={row.id}>
            <button
              type="button"
              disabled={disabled}
              aria-label={`${p.edit} ${row.value}`}
              onClick={() => {
                focusRow.current = index;
                setEditing(true);
              }}
            >
              <Folder size={15} />
              <bdi>{row.value}</bdi>
              <Pencil size={14} />
            </button>
            <Button
              danger
              disabled={disabled}
              aria-label={`${p.remove} ${row.value}`}
              onClick={() => {
                focusRow.current = 0;
                change({ ...value, rows: value.rows.filter((item) => item.id !== row.id) });
              }}
            >
              {p.remove}
            </Button>
          </div>
        ))
      ) : (
        <p className="st-note">{p.noExternal}</p>
      )}
      {dirty && (
        <SaveControls
          editor={{
            ...editor,
            discard: () => {
              setEditing(false);
              editor.discard();
            },
          }}
          onSave={() => {
            setEditing(false);
            save();
          }}
          disabled={disabled}
        />
      )}
    </section>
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
  const saved = projectForm(project, icon, detailsLoaded);
  const editor = useEditor(workspaceEditor, id, saved, reload);
  const advanced = useEditor(advancedEditor, id, saved, reload);
  const [confirm, setConfirm] = useState<"workspaces" | "delete">();
  const { patch, valid, removed, moved } = projectChanges(editor.base, editor.value, locale);
  const extras = projectChanges(advanced.base, advanced.value, locale);
  const impactedKeys = new Set([...removed, ...moved].map((root) => root.key));
  const affected = useSyncExternalStore(
    edits.subscribe,
    () => edits.list(id).filter((file) => impactedKeys.has(file.workspace)).length,
  );
  const busy = editor.busy || advanced.busy || loading;
  const canSave = valid && !busy && !affected && !!patch.workspaces;
  const canSaveAdvanced =
    !busy && extras.valid && (extras.patch.env === undefined || detailsLoaded);
  async function commit(base: ProjectForm, patch: UpdateProjectRequest) {
    if (!Object.keys(patch).length) return;
    const latest = base.variables
      ? (await client.getProject(id)).project
      : (await client.listProjects()).projects.find((item) => item.id === id);
    if (getRoute().projectId !== id || !latest || projectConflict(base, patch, latest))
      throw new Error(t.conflict);
    if (patch.workspaces && edits.list(id).some((file) => impactedKeys.has(file.workspace)))
      throw new Error(p.fileRisk);
    await client.updateProject(id, patch);
    refreshList();
    settingsChanged();
  }
  function save() {
    if (!canSave) return;
    setConfirm(undefined);
    void editor.save(() => commit(editor.base, patch));
  }
  function saveAdvanced() {
    if (!canSaveAdvanced) return;
    void advanced.save(async () => {
      await commit(advanced.base, extras.patch);
      if (advanced.base.icon !== advanced.value.icon) setProjectIcon(id, advanced.value.icon);
    });
  }
  const dirty = advanced.dirty || editor.dirty;
  return (
    <>
      <ProjectBasics
        saved={saved}
        disabled={busy}
        commit={(base, patch) => commit(base, patch).finally(reload)}
      />
      <WorkspaceList
        editor={editor}
        disabled={editor.dirty ? !canSave : busy}
        save={() => setConfirm("workspaces")}
      />
      {affected > 0 && (
        <p className="st-warning">
          {p.fileRisk} {p.fileCount}
          {affected}
        </p>
      )}
      <UsagePanel active={active} projectId={id} ready={!loading} />
      <div className="st-project-more">
        <details open={advanced.dirty}>
          <summary>
            {p.advanced}
            {advanced.dirty && ` · ${t.unsaved}`}
          </summary>
          <fieldset disabled={advanced.busy}>
            <ProjectIconPicker
              value={advanced.value.icon}
              onChange={(icon) => advanced.change({ ...advanced.value, icon })}
            />
            {advanced.value.variables ? (
              <EnvEditor
                rows={advanced.value.variables}
                onChange={(variables) => advanced.change({ ...advanced.value, variables })}
                disabled={advanced.busy || !detailsLoaded}
              />
            ) : (
              detailsLoaded && <p className="st-note">{p.reload}</p>
            )}
          </fieldset>
          {advanced.dirty && (
            <SaveControls editor={advanced} disabled={!canSaveAdvanced} onSave={saveAdvanced} />
          )}
        </details>
        <ProjectAssets active={active} projectId={id} />
        <details>
          <summary>{p.deleteProject}</summary>
          <div className="st-inline">
            <Button
              danger
              variant="outline"
              disabled={busy || dirty}
              onClick={() => setConfirm("delete")}
            >
              <Trash2 size={15} />
              {p.deleteProject}
            </Button>
            {dirty && <span className="st-note">{p.saveFirst}</span>}
          </div>
        </details>
      </div>
      {confirm === "workspaces" && patch.workspaces && (
        <Confirm
          title={p.workspace}
          confirm={t.save}
          onClose={() => setConfirm(undefined)}
          onConfirm={save}
          disabled={!canSave}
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
          {patch.workspaces.roots.length > 0 ? (
            <div>
              {p.roots}
              {patch.workspaces.roots.map((root) => (
                <div key={root.path}>{root.path}</div>
              ))}
            </div>
          ) : (
            <p className="st-note">{p.noExternal}</p>
          )}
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
      {!project && !details.loading && <UsagePanel active={active} projectId={projectId} ready />}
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
