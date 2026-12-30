import {
  deepEqualJson,
  type EngineSettings,
  type EngineSettingsPatch,
  type ModelChoice,
  type ModelInfo,
  type ModelSlotsPatch,
  WORKER_PROFILES,
} from "@eevee/protocol";

export const roles = ["Router", ...WORKER_PROFILES] as const;
export type Role = (typeof roles)[number];
export type Bindings = Record<Role, ModelChoice | null>;

export function bindings({ models }: EngineSettings): Bindings {
  return {
    Router: models?.router ?? null,
    Quick: models?.workers?.Quick ?? null,
    Balanced: models?.workers?.Balanced ?? null,
    Precise: models?.workers?.Precise ?? null,
  };
}

export function modelChanges(base: Bindings, next: Bindings, current: Bindings) {
  const changes: ModelSlotsPatch = {};
  for (const role of roles) {
    const choice = next[role];
    if (deepEqualJson(choice, base[role]) || deepEqualJson(choice, current[role])) continue;
    if (!deepEqualJson(base[role], current[role])) return { conflict: role };
    if (role === "Router") changes.router = choice;
    else changes.workers = { ...changes.workers, [role]: choice };
  }
  const patch: EngineSettingsPatch = { models: changes };
  return { patch };
}

export function levels(model?: ModelInfo) {
  return model?.reasoning ? (model.supportedThinkingLevels ?? []) : [];
}

export function selectModel(model: ModelInfo, previous: ModelChoice | null): ModelChoice {
  const allowed = levels(model);
  const level = previous?.thinkingLevel;
  const thinkingLevel =
    level && allowed.includes(level) ? level : allowed.length === 1 ? allowed[0] : undefined;
  return { provider: model.provider, modelId: model.id, ...(thinkingLevel && { thinkingLevel }) };
}

export function sameModel(model: ModelInfo, choice: ModelChoice | null) {
  return model.provider === choice?.provider && model.id === choice.modelId;
}

export function mergeBindings(base: Bindings, draft: Bindings, saved: Bindings): Bindings {
  const merged = { ...draft };
  for (const role of roles) if (deepEqualJson(draft[role], base[role])) merged[role] = saved[role];
  return merged;
}

export type RoleBindings = { saved: Bindings; draft: Bindings };

export function roleUsage(saved: Bindings, draft: Bindings, provider: string, modelId?: string) {
  const matches = (choice: ModelChoice | null) =>
    choice?.provider === provider && (modelId === undefined || choice.modelId === modelId);
  return {
    current: roles.filter((role) => matches(saved[role])),
    pending: roles.filter(
      (role) => matches(draft[role]) && !deepEqualJson(saved[role], draft[role]),
    ),
  };
}

export function modelRequirement(value: Bindings, models: ModelInfo[]) {
  if (!value.Router) return "router";
  if (!WORKER_PROFILES.some((role) => value[role])) return "worker";
  if (
    roles.some(
      (role) => value[role] && !models.some((m) => m.available && sameModel(m, value[role])),
    )
  )
    return "unavailable";
  return undefined;
}

export function groupedModels(
  models: ModelInfo[],
  query: string,
  preferred?: string,
  names?: ReadonlyMap<string, string>,
) {
  const words = query.toLowerCase().trim().split(/\s+/);
  const filtered = models.filter(({ provider, id, name, available }) => {
    const text = `${provider} ${names?.get(provider) ?? ""} ${name} ${id}`.toLowerCase();
    return available && words.every((word) => text.includes(word));
  });
  if (preferred)
    filtered.sort((a, b) => Number(b.provider === preferred) - Number(a.provider === preferred));
  return Map.groupBy(filtered, (model) => model.provider);
}
