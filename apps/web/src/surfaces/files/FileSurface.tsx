import { projectFileRoots, type WorkspaceGitStatus, type WorkspaceKey } from "@eevee/protocol";
import { useEffect, useLayoutEffect, useState } from "react";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { runAction } from "../../lib/workbench-actions.ts";
import type { ProjectRoute } from "../../route.ts";
import { getRoute, navigate, useProjectRoute } from "../../router-store.ts";
import { Button, EmptyState, ErrorBanner, Spinner } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { type Draft, edits } from "./drafts.ts";
import { FileEditor } from "./FileEditor.tsx";
import { FileReader } from "./FileReader.tsx";
import { useLabels } from "./labels.ts";
import { revealFile, useWorkspace } from "./workspace.ts";
import "./document.css";

export function FileSurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  const t = useLabels();
  const { projectId, ws, path } = route;
  const workspace = useWorkspace(projectId, active);
  if (!active) return null;
  if (path === undefined || (!path && !ws))
    return (
      <EmptyState
        title={t.select}
        action={<Button onClick={() => runAction("file-search")}>{t.search}</Button>}
      />
    );
  if (!workspace.project)
    return workspace.projects.error ? (
      <ErrorBanner error={workspace.projects.error} onRetry={workspace.projects.refresh} />
    ) : (
      <Spinner />
    );
  const binding = projectFileRoots(workspace.project).find((root) => root.key === ws)?.binding;
  return (
    <section className="fp-document panel-stack" aria-label={path}>
      <Document
        key={JSON.stringify([projectId, ws, path])}
        route={route}
        path={path}
        binding={binding}
        git={workspace.git}
        pulse={workspace.pulse}
        refresh={workspace.refresh}
      />
    </section>
  );
}
function currentPath(
  git: WorkspaceGitStatus[] | undefined,
  workspace: WorkspaceKey | undefined,
  path: string,
  revision?: "HEAD",
) {
  if (revision !== "HEAD") return path;
  const repo = git?.find((item) => item.workspace === workspace);
  return repo?.entries.find((entry) => entry.prevRelPath === path)?.relPath ?? path;
}
function Document({
  route,
  path,
  binding,
  git,
  pulse,
  refresh,
}: {
  route: ProjectRoute;
  path: string;
  binding?: number;
  git?: WorkspaceGitStatus[];
  pulse: number;
  refresh: () => void;
}) {
  const t = useLabels();
  const { projectId, ws, revision } = route;
  const id = ws ? { projectId, workspace: ws, path } : undefined;
  const [editing, edit] = useState<Draft | undefined>(() => id && edits.read(id));
  const lookup = currentPath(git, ws, path, revision);
  const deleted = git
    ?.find((item) => item.workspace === ws)
    ?.entries.some((entry) => entry.relPath === path && entry.status === "D");
  const diff = route.mode === "diff" || !!revision || !!deleted;
  const target = useQuery(
    JSON.stringify([projectId, ws, lookup, binding, diff]),
    !editing && (!ws || binding !== undefined),
    (signal) =>
      client.resolveProjectFile(
        projectId,
        { workspace: ws, path: lookup, diff: diff || undefined },
        signal,
      ),
  );
  const resolved = target.data;
  const file = resolved && "file" in resolved ? resolved.file : undefined;
  const directory = resolved && "directory" in resolved ? resolved.directory : undefined;
  useLayoutEffect(() => {
    const found = file ?? directory;
    if (!found || getRoute() !== route) return;
    if (found.workspace !== ws || found.path !== path) {
      navigate({ ...route, ws: found.workspace, path: found.path }, { replace: true });
      return;
    }
    if (directory) {
      runAction("show-sidebar");
      revealFile({ projectId, ...directory, directory: true });
    }
  }, [route, ws, path, projectId, file, directory]);
  const [checked, setChecked] = useState(pulse);
  useEffect(() => {
    if (checked === pulse) return;
    setChecked(pulse);
    if (!editing) target.refresh();
  }, [checked, pulse, target.refresh, editing]);
  if (editing && id)
    return (
      <FileEditor
        id={id}
        initial={editing}
        binding={binding}
        pulse={pulse}
        line={route.line}
        close={() => edit(undefined)}
        refresh={refresh}
      />
    );
  if (ws && binding === undefined) return <EmptyState title={t.missing} />;
  if (target.error !== undefined)
    return <ErrorBanner title={t.readError} error={target.error} onRetry={target.refresh} />;
  if (directory)
    return (
      <EmptyState
        title={t.dir}
        action={
          <Button
            onClick={() => {
              runAction("show-sidebar");
              revealFile({ projectId, ...directory, directory: true });
            }}
          >
            {t.reveal}
          </Button>
        }
      />
    );
  if (!id || !file || file.path !== id.path || file.workspace !== id.workspace)
    return (
      <div className="fp-loading">
        <Spinner />
      </div>
    );
  return <FileReader id={id} file={file} git={git} pulse={pulse} refresh={refresh} edit={edit} />;
}
