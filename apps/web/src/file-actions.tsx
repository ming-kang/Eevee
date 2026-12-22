import { opensInDefaultApp, type ProjectId, type WorkspaceFile } from "@eevee/protocol";
import { AppWindow, FolderOpen, Route } from "lucide-react";
import type { MenuAction } from "./action-menu.tsx";
import { openNatively } from "./open-natively.ts";
import { showError, showToast } from "./toast.tsx";
import { workspacePath } from "./workspace-path.ts";

export function fileActions({
  projectId,
  directory,
  file,
  folder = false,
  deleted = false,
}: {
  projectId: ProjectId;
  directory: string;
  file: Pick<WorkspaceFile, "workspace" | "path" | "name">;
  folder?: boolean;
  deleted?: boolean;
}): MenuAction[] {
  const copyPath: MenuAction = {
    label: "Copy path",
    icon: <Route />,
    run: () =>
      void navigator.clipboard.writeText(workspacePath(directory, file.path)).then(
        () => showToast("Path copied"),
        () => showError("Copy failed"),
      ),
  };
  if (deleted) return [copyPath];
  return [
    copyPath,
    ...(!folder && opensInDefaultApp(file.name)
      ? [
          {
            label: "Open in default app" as const,
            icon: <AppWindow />,
            run: () => void openNatively(projectId, file, "open"),
          },
        ]
      : []),
    {
      label: "Show in folder",
      icon: <FolderOpen />,
      run: () => void openNatively(projectId, file, "reveal"),
    },
  ];
}
