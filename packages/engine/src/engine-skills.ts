import {
  discoverSkillsWithDiagnostics,
  expandSkillReferences,
  resolveSkillTriggerMode,
} from "@eevee/agent";
import {
  type PatchSkillsPolicyRequest,
  PatchSkillsPolicyRequestSchema,
  type ProjectId,
  type ProjectSummary,
  type PutSkillsPolicyRequest,
  PutSkillsPolicyRequestSchema,
  parseWithSchema,
  type SkillEntry,
  type SkillPolicyMap,
  type SkillsListResponse,
  type SkillTriggerMode,
} from "@eevee/protocol";
import {
  type ConfigMutationDeps,
  commitConfig,
  effectiveSkillsPolicy,
  KV_SKILLS_POLICY,
  readGlobalSkillsPolicy,
} from "./engine-config.ts";
import { EngineError, guardAsync } from "./engine-error.ts";
import type { EngineStore } from "./store.ts";

export type SkillsDeps = {
  readonly store: EngineStore;
  readonly userHomeDir?: string | null;
  readonly requireProject: (projectId: ProjectId) => ProjectSummary;
};

export type SkillsHandle = {
  list(projectId?: ProjectId): Promise<SkillsListResponse>;
  putPolicy(input: PutSkillsPolicyRequest, projectId?: ProjectId): Promise<SkillsListResponse>;
  patchPolicy(input: PatchSkillsPolicyRequest, projectId?: ProjectId): Promise<SkillsListResponse>;
};

function applySkillsPolicyPatch(
  current: SkillPolicyMap,
  entries: Readonly<Record<string, SkillTriggerMode | null>>,
): SkillPolicyMap {
  const next: Record<string, SkillTriggerMode> = { ...current };
  for (const [name, mode] of Object.entries(entries)) {
    if (mode === null) {
      delete next[name];
    } else {
      next[name] = mode;
    }
  }
  return next;
}

export function createSkillsHandle(deps: SkillsDeps & ConfigMutationDeps): SkillsHandle {
  const enqueuePolicy = (projectId: ProjectId | undefined, save: () => void) =>
    commitConfig(deps, projectId, () => {
      save();
      return listSkills(deps, projectId);
    });

  return {
    list: guardAsync(deps.assertOpen, (projectId) => listSkills(deps, projectId)),
    putPolicy: guardAsync(deps.assertOpen, (input, projectId) =>
      enqueuePolicy(projectId, () =>
        projectId === undefined
          ? putGlobalSkillsPolicy(deps, input)
          : putProjectSkillsPolicy(deps, projectId, input),
      ),
    ),
    patchPolicy: guardAsync(deps.assertOpen, (input, projectId) =>
      enqueuePolicy(projectId, () =>
        projectId === undefined
          ? patchGlobalSkillsPolicy(deps, input)
          : patchProjectSkillsPolicy(deps, projectId, input),
      ),
    ),
  };
}

async function listSkills(deps: SkillsDeps, projectId?: ProjectId): Promise<SkillsListResponse> {
  const project = projectId === undefined ? undefined : deps.requireProject(projectId);
  const globalPolicy = readGlobalSkillsPolicy(deps.store);
  const projectPolicy =
    projectId === undefined ? undefined : deps.store.getProjectSkillsPolicy(projectId);
  const effectivePolicy =
    projectId === undefined ? globalPolicy : effectiveSkillsPolicy(deps.store, projectId);
  const { skills, diagnostics } = await discoverSkillsWithDiagnostics({
    ...(project === undefined ? {} : { workspaces: project.workspaces }),
    ...(deps.userHomeDir === undefined ? {} : { userHomeDir: deps.userHomeDir }),
  });

  const entries: SkillEntry[] = skills.map((skill) => {
    const defaultMode = resolveSkillTriggerMode(skill);
    const effectiveMode = resolveSkillTriggerMode(skill, effectivePolicy);
    const globalOverride = Object.hasOwn(globalPolicy, skill.name)
      ? globalPolicy[skill.name]
      : undefined;
    const projectOverride =
      projectPolicy !== undefined && Object.hasOwn(projectPolicy, skill.name)
        ? projectPolicy[skill.name]
        : undefined;
    return {
      name: skill.name,
      description: skill.description,
      path: skill.path,
      baseDir: skill.baseDir,
      source: skill.source,
      ...(skill.workspace === undefined ? {} : { workspace: skill.workspace }),
      disableModelInvocation: skill.disableModelInvocation,
      defaultMode,
      effectiveMode,
      ...(globalOverride === undefined ? {} : { globalOverride }),
      ...(projectOverride === undefined ? {} : { projectOverride }),
    };
  });

  return {
    skills: entries,
    diagnostics: diagnostics.map((item) => ({
      type: item.type,
      message: item.message,
      path: item.path,
      ...(item.skillName === undefined ? {} : { skillName: item.skillName }),
    })),
    globalPolicy,
    ...(projectPolicy === undefined ? {} : { projectPolicy }),
  };
}

function putGlobalSkillsPolicy(deps: SkillsDeps, input: PutSkillsPolicyRequest): void {
  const validated = parseWithSchema(PutSkillsPolicyRequestSchema, input, "PutSkillsPolicyRequest");
  if (validated.policy === null || Object.keys(validated.policy).length === 0) {
    deps.store.deleteKv(KV_SKILLS_POLICY);
  } else {
    deps.store.setKv(KV_SKILLS_POLICY, { ...validated.policy });
  }
}

function putProjectSkillsPolicy(
  deps: SkillsDeps,
  projectId: ProjectId,
  input: PutSkillsPolicyRequest,
): void {
  deps.requireProject(projectId);
  const validated = parseWithSchema(PutSkillsPolicyRequestSchema, input, "PutSkillsPolicyRequest");
  deps.store.setProjectSkillsPolicy(
    projectId,
    validated.policy === null ? null : { ...validated.policy },
  );
}

function patchGlobalSkillsPolicy(deps: SkillsDeps, input: PatchSkillsPolicyRequest): void {
  const validated = parseWithSchema(
    PatchSkillsPolicyRequestSchema,
    input,
    "PatchSkillsPolicyRequest",
  );
  const next = applySkillsPolicyPatch(readGlobalSkillsPolicy(deps.store), validated.entries);
  if (Object.keys(next).length === 0) {
    deps.store.deleteKv(KV_SKILLS_POLICY);
  } else {
    deps.store.setKv(KV_SKILLS_POLICY, next);
  }
}

function patchProjectSkillsPolicy(
  deps: SkillsDeps,
  projectId: ProjectId,
  input: PatchSkillsPolicyRequest,
): void {
  deps.requireProject(projectId);
  const validated = parseWithSchema(
    PatchSkillsPolicyRequestSchema,
    input,
    "PatchSkillsPolicyRequest",
  );
  const current = deps.store.getProjectSkillsPolicy(projectId) ?? {};
  const next = applySkillsPolicyPatch(current, validated.entries);
  deps.store.setProjectSkillsPolicy(projectId, Object.keys(next).length === 0 ? null : next);
}

export async function expandMessageSkills(
  deps: SkillsDeps,
  projectId: ProjectId,
  text: string,
): Promise<string> {
  if (!text.includes("/skill:")) return text;
  const project = deps.requireProject(projectId);
  const { skills } = await discoverSkillsWithDiagnostics({
    workspaces: project.workspaces,
    ...(deps.userHomeDir === undefined ? {} : { userHomeDir: deps.userHomeDir }),
  });
  deps.requireProject(projectId);
  const policy = effectiveSkillsPolicy(deps.store, projectId);
  const expanded = await expandSkillReferences(text, skills, { policy });
  if (expanded.blocked.length > 0) {
    const names = expanded.blocked.map((entry) => entry.name).join(", ");
    throw new EngineError(400, "skill_disabled", `Disabled skill(s): ${names}`);
  }
  return expanded.text;
}
