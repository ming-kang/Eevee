import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import { discardProjectDraft } from "../composer/draft-store.ts";
import { edits } from "../surfaces/files/drafts.ts";
import { forgetProjectIcon } from "./project-icons.tsx";
import { forget, recall, remember } from "./storage.ts";
import { forgetTabs } from "./tabs.ts";

const selected = "eevee:selected-project";
export function lastProject(projects: readonly ProjectSummary[]) {
  const id = recall(selected);
  return projects.find((item) => item.id === id) ?? projects[0];
}
export function selectProject(projectId: ProjectId) {
  remember(selected, projectId);
}
export function removeProjectState(projectId: ProjectId) {
  discardProjectDraft(projectId);
  if (recall(selected) === projectId) forget(selected);
  forgetTabs(projectId);
  forgetProjectIcon(projectId);
  for (const { workspace, path } of edits.list(projectId))
    edits.update({ projectId, workspace, path });
  try {
    sessionStorage.removeItem(`eevee:files:expanded:${projectId}`);
  } catch {}
}
