import type { ProjectId, Workspace } from "@eevee/protocol";
import { useLayoutEffect, useState } from "react";
import { client } from "../../lib/client.ts";
import { rowId, type TreeRow } from "./tree-model.ts";
import { type DirectoryPages, DirectoryRequests } from "./tree-pages.ts";

export function useDirectoryBrowser(
  projectId: ProjectId,
  roots: readonly Workspace[] | undefined,
  scope: string,
  pulse: number,
  active: boolean,
  ordinary: boolean,
) {
  const [enabled, setEnabled] = useState(false);
  const [pages, setPages] = useState<DirectoryPages>(new Map());
  const [requests] = useState(() => new DirectoryRequests(setPages));
  useLayoutEffect(() => {
    void scope;
    requests.clear();
  }, [scope, requests]);
  useLayoutEffect(() => {
    void pulse;
    if (active && ordinary) return () => requests.cancelPending();
  }, [requests, active, ordinary, pulse]);
  function display(on: boolean) {
    if (!on) requests.clear();
    setEnabled(on);
  }
  function load(row: TreeRow) {
    const root = roots?.find((root) => root.key === row.workspace);
    if (!root || !enabled || !ordinary || !active || !row.ignored) return;
    void requests.load(rowId(row), (cursor, signal) =>
      client.listProjectDirectory(projectId, {
        workspace: root.key,
        binding: root.binding,
        path: row.path,
        cursor,
        signal,
      }),
    );
  }
  return {
    enabled,
    display,
    pages: enabled && ordinary ? pages : undefined,
    load,
    clear: (id?: string) => requests.clear(id),
  };
}
