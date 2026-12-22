import type { GitFileStatusCode, ProjectSummary } from "@eevee/protocol";
import { useCallback, useMemo, useState } from "react";
import { api, useQuery } from "./api.ts";
import type { WorkspaceGitInfo } from "./file-tree.ts";

export type WorkspaceGit = {
  readonly byWorkspace: ReadonlyMap<number, WorkspaceGitInfo>;
  readonly pending: boolean;
  readonly refresh: () => void;
};

export function useWorkspaceGit(project: ProjectSummary, active: boolean): WorkspaceGit {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((current) => current + 1), []);
  const load = useCallback(
    (signal: AbortSignal) => api.getProjectGitStatus(project.id, signal),
    [project.id],
  );
  const { data, error } = useQuery(load, project.updatedAt + revision, active);
  const byWorkspace = useMemo(() => {
    const map = new Map<number, WorkspaceGitInfo>();
    for (const { workspace, isGitRepo, entries } of data?.workspaces ?? []) {
      const statusByPath = new Map<string, GitFileStatusCode>();
      for (const entry of entries) statusByPath.set(entry.relPath, entry.status);
      map.set(workspace, { isGitRepo, statusByPath, entries });
    }
    return map;
  }, [data]);
  const pending = !data && !error;
  return useMemo(() => ({ byWorkspace, pending, refresh }), [byWorkspace, pending, refresh]);
}
