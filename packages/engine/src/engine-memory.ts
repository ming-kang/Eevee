import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  MemoryOverviewResponse,
  MemoryReportReply,
  MemorySearchQuery,
  MemorySearchResponse,
  MemoryZoomQuery,
  MemoryZoomResponse,
  ProjectMemoryResponse,
  PutProjectMemoryRequest,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { inProject, type ProjectOpsDeps } from "./project-ops-deps.ts";

export function getProjectMemory(deps: ProjectOpsDeps, projectId: string): ProjectMemoryResponse {
  const project = deps.requireProject(projectId);
  return { projectId: project.id, memory: project.memory ?? null };
}

export function putProjectMemory(
  deps: ProjectOpsDeps,
  projectId: string,
  input: PutProjectMemoryRequest,
): ProjectMemoryResponse {
  deps.requireProject(projectId);
  const updated = deps.store.updateProject(projectId, { memory: input.memory });
  if (updated === undefined) {
    throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
  }
  return { projectId: updated.id, memory: updated.memory ?? null };
}

export function searchRouterMemory(
  deps: ProjectOpsDeps,
  projectId: string,
  query: MemorySearchQuery,
): Promise<MemorySearchResponse> {
  return inProject(deps, projectId, (handle) => handle.memory.search(query, BACKGROUND_CONTEXT));
}

export function zoomRouterMemory(
  deps: ProjectOpsDeps,
  projectId: string,
  query: MemoryZoomQuery,
): Promise<MemoryZoomResponse> {
  return inProject(deps, projectId, (handle) => handle.memory.zoom(query, BACKGROUND_CONTEXT));
}

export function routerMemoryOverview(
  deps: ProjectOpsDeps,
  projectId: string,
): Promise<MemoryOverviewResponse> {
  return inProject(deps, projectId, (handle) => handle.memory.overview(BACKGROUND_CONTEXT));
}

export function routerMemoryReply(
  deps: ProjectOpsDeps,
  projectId: string,
  leafId: number,
): Promise<MemoryReportReply> {
  return inProject(deps, projectId, (handle) =>
    handle.memory.reportReply(leafId, BACKGROUND_CONTEXT),
  );
}
