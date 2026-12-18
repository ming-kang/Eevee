import type { ProjectId, ProjectMemoryResponse, PutProjectMemoryRequest } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import type { ProjectOpsDeps } from "./project-ops-deps.ts";

export function getProjectMemory(
  deps: ProjectOpsDeps,
  projectId: ProjectId,
): ProjectMemoryResponse {
  const project = deps.requireProject(projectId);
  return { projectId: project.id, memory: project.memory ?? null };
}

export function putProjectMemory(
  deps: ProjectOpsDeps,
  projectId: ProjectId,
  input: PutProjectMemoryRequest,
): ProjectMemoryResponse {
  deps.requireProject(projectId);
  const updated = deps.store.updateProject(projectId, { memory: input.memory });
  if (updated === undefined) {
    throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
  }
  return { projectId: updated.id, memory: updated.memory ?? null };
}
