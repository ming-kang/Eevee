import type { ProjectId } from "@eevee/protocol";
import { invalidateWorkspaceFiles, retireProject } from "./api.ts";
import { clearBoardOrder } from "./board-order.ts";
import { documentTabsKey } from "./document-tabs.ts";
import { clearProjectTreeExpansion } from "./file-tree.ts";
import { clearProjectQuestions } from "./question-draft.ts";
import { readStorage, removeStorage, writeStorage } from "./storage.ts";
import { clearProjectPositions } from "./transcript-position.ts";
import { clearProjectDrafts } from "./use-draft.ts";
import { clearProjectWorkedFolds } from "./worked-folds.ts";

const iconKey = (id: ProjectId) => `eevee:project-icon:${id}`;
const iconCache = new Map<string, string | undefined>();
export function getProjectIcon(id: ProjectId): string | undefined {
  if (iconCache.has(id)) return iconCache.get(id);
  const value = readStorage(iconKey(id)) ?? undefined;
  iconCache.set(id, value);
  return value;
}
export function setProjectIcon(id: ProjectId, icon: string) {
  writeStorage(iconKey(id), icon);
  iconCache.set(id, icon);
}
function clearProjectIcon(id: ProjectId) {
  removeStorage(iconKey(id));
  iconCache.delete(id);
}
export function cleanupProjectClientState(id: ProjectId) {
  retireProject(id);
  invalidateWorkspaceFiles(id);
  clearProjectIcon(id);
  clearProjectDrafts(id);
  clearProjectPositions(id);
  clearProjectQuestions(id);
  clearProjectTreeExpansion(id);
  clearProjectWorkedFolds(id);
  clearBoardOrder(id);
  removeStorage(documentTabsKey(id));
}
