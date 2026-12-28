import {
  opensInDefaultApp,
  type ProjectId,
  type Workspace,
  type WorkspaceFile,
} from "@eevee/protocol";
import { AppWindow, FolderOpen, Route } from "lucide-react";
import type { MenuAction } from "./action-menu.tsx";
import { copyText } from "./copy-text.ts";
import { openNatively } from "./open-natively.ts";
import { workspacePath } from "./workspace-path.ts";

export function fileActions({
  projectId,
  directory,
  file,
  folder = false,
  deleted = false,
}: {
  projectId: ProjectId;
  directory: Workspace;
  file: Pick<WorkspaceFile, "path" | "name">;
  folder?: boolean;
  deleted?: boolean;
}): MenuAction[] {
  const copyPath: MenuAction = {
    label: "Copy path",
    icon: <Route />,
    run: () => void copyText(workspacePath(directory.path, file.path), "Path copied"),
  };
  if (deleted) return [copyPath];
  return [
    copyPath,
    ...(!folder && opensInDefaultApp(file.name)
      ? [
          {
            label: "Open in default app" as const,
            icon: <AppWindow />,
            run: () => void openNatively(projectId, directory.key, file.path, "open"),
          },
        ]
      : []),
    {
      label: "Show in folder",
      icon: <FolderOpen />,
      run: () => void openNatively(projectId, directory.key, file.path, "reveal"),
    },
  ];
}
