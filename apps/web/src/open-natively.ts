import { type OpenWorkspaceFileRequest, type ProjectId, workspaceKey } from "@eevee/protocol";
import { api } from "./api.ts";
import { toProblem } from "./error-messages.ts";
import { showError } from "./toast.ts";

export async function openNatively(
  projectId: ProjectId,
  root: string,
  path: string,
  action: OpenWorkspaceFileRequest["action"],
): Promise<void> {
  try {
    await api.openWorkspaceFile(projectId, { workspace: workspaceKey(root), path }, action);
  } catch (error) {
    showError("Action failed: {message}", toProblem(error));
  }
}
