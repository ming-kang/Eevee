import type { OpenWorkspaceFileRequest, ProjectId, WorkspaceFile } from "@eevee/protocol";
import { api } from "./api.ts";
import { toProblem } from "./error-messages.ts";
import { showError, showToast } from "./toast.tsx";

export async function openNatively(
  projectId: ProjectId,
  file: Pick<WorkspaceFile, "workspace" | "path">,
  action: OpenWorkspaceFileRequest["action"],
): Promise<void> {
  try {
    await api.openWorkspaceFile(projectId, file, action);
    showToast(action === "open" ? "Opened in its default app" : "Shown in its folder");
  } catch (error) {
    showError("Action failed: {message}", toProblem(error));
  }
}
