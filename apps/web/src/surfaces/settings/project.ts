import { deepEqualJson, type ProjectDetail, type UpdateProjectRequest } from "@eevee/protocol";
import type { DraftStore } from "../../composer/draft-store.ts";
import type { Locale } from "../../i18n.ts";
import {
  type EnvRow,
  envRowsFromRecord,
  projectEnvFromRows,
  type WorkspaceRow,
  workspaceEdits,
  workspaceRows,
} from "../../workbench/project-form/fields.ts";

export type ProjectForm = {
  title: string;
  instructions: string;
  rows: WorkspaceRow[];
  variables?: EnvRow[];
  revision: number;
  icon: string;
};

export function projectForm(
  project: ProjectDetail,
  icon: string,
  hasDetails: boolean,
): ProjectForm {
  return {
    title: project.title,
    instructions: project.sharedInstructions ?? "",
    rows: workspaceRows(project.workspaces),
    variables: hasDetails ? envRowsFromRecord(project.env) : undefined,
    revision: project.workspaceRevision,
    icon,
  };
}

export type BasicField = "title" | "instructions";

export function basicPatch(
  base: ProjectForm,
  field: BasicField,
  value: string,
): UpdateProjectRequest {
  if (base[field] === value) return {};
  if (field === "instructions") return { sharedInstructions: value || null };
  const title = value.trim();
  return title && title !== base.title ? { title } : {};
}

export function projectChanges(base: ProjectForm, value: ProjectForm, locale: Locale) {
  const patch: UpdateProjectRequest = {
    ...basicPatch(base, "title", value.title),
    ...basicPatch(base, "instructions", value.instructions),
  };
  const { roots, issues } = workspaceEdits(value.rows, locale);
  const before = workspaceEdits(base.rows).roots;
  if (!deepEqualJson(before, roots)) patch.workspaces = { revision: base.revision, roots };
  const removed = before.filter((old) => !roots.some((root) => root.key === old.key));
  const moved = before.filter((old) =>
    roots.some((root) => root.key === old.key && root.path !== old.path),
  );
  const env = value.variables && projectEnvFromRows(value.variables, locale);
  const originalEnv = base.variables && projectEnvFromRows(base.variables);
  if (
    env &&
    "env" in env &&
    originalEnv &&
    "env" in originalEnv &&
    !deepEqualJson(originalEnv.env, env.env)
  ) {
    patch.env = Object.keys(env.env).length ? env.env : null;
  }
  const valid = !!value.title.trim() && !Object.keys(issues).length && !(env && "issue" in env);
  return { patch, removed, moved, valid };
}

export function projectConflict(
  base: ProjectForm,
  patch: UpdateProjectRequest,
  latest: ProjectDetail,
) {
  if (patch.workspaces && latest.workspaceRevision !== base.revision) return true;
  if (patch.title !== undefined && latest.title !== base.title && latest.title !== patch.title)
    return true;
  if (
    patch.sharedInstructions !== undefined &&
    (latest.sharedInstructions ?? "") !== base.instructions &&
    (latest.sharedInstructions ?? null) !== patch.sharedInstructions
  )
    return true;
  if (patch.env === undefined) return false;
  const original = base.variables && projectEnvFromRows(base.variables);
  return (
    !original ||
    !("env" in original) ||
    (!deepEqualJson(original.env, latest.env ?? {}) &&
      !deepEqualJson(patch.env ?? {}, latest.env ?? {}))
  );
}

type DraftSnapshot = ReturnType<DraftStore["snapshot"]>;

export function assetBlock(state: DraftSnapshot, assetId: string) {
  if (state.loading || state.unsaved || state.sending) return "unknown";
  const { draft, outbox } = state;
  const candidates = [draft, draft.returned?.previous, outbox, outbox?.returned?.previous];
  for (const content of candidates) {
    if (
      content?.attachments.some(
        (item) =>
          item.status === "ready" && item.file.kind === "asset" && item.file.assetId === assetId,
      )
    )
      return "referenced";
  }
  if (
    candidates.some((content) => content?.attachments.some((item) => item.status === "uploading"))
  )
    return "unknown";
  return undefined;
}
