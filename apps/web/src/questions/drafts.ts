import type { ProjectId, QuestionId } from "@eevee/protocol";
import { onProjectRemoved } from "../store/project-removal.ts";
import { forget, recall, remember } from "../workbench/storage.ts";
import { type Draft, emptyDraft } from "./answers.ts";

const key = (projectId: ProjectId) => `eevee:question-drafts:${projectId}`;
onProjectRemoved((projectId) => forget(key(projectId)));

function readProject(projectId: ProjectId): Record<string, unknown> {
  try {
    const value = JSON.parse(recall(key(projectId)) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  return {};
}

function restore(value: unknown): Draft {
  if (!value || typeof value !== "object") return emptyDraft();
  const entry = value as Partial<Draft>;
  return {
    selected: Array.isArray(entry.selected)
      ? entry.selected.filter((item) => typeof item === "string")
      : [],
    custom: typeof entry.custom === "string" ? entry.custom : "",
    includeCustom: entry.includeCustom === true,
    note: typeof entry.note === "string" ? entry.note : "",
  };
}

export function readDrafts(projectId: ProjectId, questionId: QuestionId) {
  const fields = readProject(projectId)[questionId];
  return Array.isArray(fields) ? fields.map(restore) : [];
}

export function saveDrafts(projectId: ProjectId, questionId: QuestionId, drafts: Draft[]) {
  const project = readProject(projectId);
  if (
    drafts.some((item) => item.selected.length || item.custom || item.note || item.includeCustom)
  ) {
    project[questionId] = drafts;
  } else {
    if (!(questionId in project)) return;
    delete project[questionId];
  }
  if (Object.keys(project).length) remember(key(projectId), JSON.stringify(project));
  else forget(key(projectId));
}
