import type { OpenWorkspaceFileRequest, ProjectId, WorkspaceFile } from "@eevee/protocol";
import { api } from "./api.ts";
import { toProblem } from "./error-messages.ts";
import { showError } from "./toast.tsx";

export async function openNatively(
  projectId: ProjectId,
  file: Pick<WorkspaceFile, "workspace" | "path">,
  action: OpenWorkspaceFileRequest["action"],
): Promise<void> {
  try {
    await api.openWorkspaceFile(projectId, file, action);
  } catch (error) {
    showError("Action failed: {message}", toProblem(error));
  }
}
