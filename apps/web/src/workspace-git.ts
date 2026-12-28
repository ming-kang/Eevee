import {
  deepEqualJson,
  type GitFileStatusCode,
  type ProjectState,
  type ProjectSummary,
  type WorkspaceKey,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, useQuery } from "./api.ts";
import type { WorkspaceGitInfo } from "./file-tree.ts";
import { knownItems, noticeWorkspaces } from "./project-list-refresh.ts";

export type WorkspaceGit = {
  readonly byWorkspace: ReadonlyMap<WorkspaceKey, WorkspaceGitInfo>;
  readonly pending: boolean;
  readonly refresh: () => void;
};

const FOCUS_INTERVAL_MS = 5_000;

const runsInProgress = (state: ProjectState | undefined) =>
  (state?.router.activity === "running" ? 1 : 0) + (state?.counts.runningTickets ?? 0);

export function useWorkspacePulse(state: ProjectState | undefined) {
  const [pulse, setPulse] = useState(0);
  const running = runsInProgress(state);
  const [previous, setPrevious] = useState(running);
  if (previous !== running) {
    setPrevious(running);
    if (running < previous) setPulse((current) => current + 1);
  }
  useEffect(() => {
    let last = Date.now();
    const returned = () => {
      if (document.hidden || Date.now() - last < FOCUS_INTERVAL_MS) return;
      last = Date.now();
      setPulse((current) => current + 1);
    };
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    return () => {
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
    };
  }, []);
  return pulse;
}

export function useSettled<T>(value: T): T {
  const [settled, setSettled] = useState(value);
  if (settled === value) return value;
  if (deepEqualJson(settled, value)) return settled;
  setSettled(value);
  return value;
}

export function useWorkspaceGit(
  project: ProjectSummary,
  active: boolean,
  pulse: number,
): WorkspaceGit {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((current) => current + 1), []);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const status = await api.getProjectGitStatus(project.id, signal);
      noticeWorkspaces(project.id, status.workspaces);
      return status;
    },
    [project.id],
  );
  const { data: latest, error } = useQuery(load, project.updatedAt + revision + pulse, active, {
    cacheKey: `git:${project.id}:${project.workspaceRevision}`,
  });
  const data = useSettled(latest);
  const byWorkspace = useMemo(() => {
    const map = new Map<WorkspaceKey, WorkspaceGitInfo>();
    for (const { workspace, isGitRepo, entries } of knownItems(
      project.workspaces,
      data?.workspaces ?? [],
    )) {
      const statusByPath = new Map<string, GitFileStatusCode>();
      for (const entry of entries) statusByPath.set(entry.relPath, entry.status);
      map.set(workspace, { isGitRepo, statusByPath, entries });
    }
    return map;
  }, [data, project.workspaces]);
  const pending = !data && !error;
  return useMemo(() => ({ byWorkspace, pending, refresh }), [byWorkspace, pending, refresh]);
}
