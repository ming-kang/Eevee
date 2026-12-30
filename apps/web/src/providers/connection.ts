import {
  type CompatFieldInfo,
  type CreateProviderRequest,
  deepEqualJson,
  type ImportProviderModelsRequest,
  type ProbeProviderRequest,
  type ProbeProviderResponse,
  type ProviderCatalogResponse,
  type ProviderDetail,
  type UpsertProviderRequest,
} from "@eevee/protocol";
import {
  checkId,
  checkUrl,
  compatDraft,
  compatValues,
  headerRows,
  headerValues,
} from "./fields.ts";
import type { Labels } from "./labels.ts";
import { availableId, presetForUrl, slug, validBaseUrl } from "./presets.ts";

export function connectionDraft(config?: ProviderDetail["config"]) {
  return {
    id: undefined as string | undefined,
    name: config?.name,
    baseUrl: config?.baseUrl ?? "",
    api: config?.api,
    key: "",
    authHeader: config?.authHeader,
    headers: headerRows(config?.headers),
    compat: compatDraft(config?.compat),
  };
}
export type ConnectionDraft = ReturnType<typeof connectionDraft>;

export function defaultsFor(
  provider: ProviderDetail | undefined,
  catalog: ProviderCatalogResponse,
) {
  if (!provider || provider.kind === "custom") return {};
  const builtin = catalog.providers.find((p) => p.id === provider.id);
  return {
    baseUrl:
      builtin?.baseUrl ?? (provider.config?.baseUrl === undefined ? provider.baseUrl : undefined),
    api:
      builtin?.apis.length === 1
        ? builtin.apis[0]
        : provider.config?.api === undefined
          ? provider.api
          : undefined,
  };
}

export function customValues(draft: ConnectionDraft, apis: string[], taken: ReadonlySet<string>) {
  const preset = presetForUrl(draft.baseUrl, apis, taken);
  const name = draft.name ?? preset.name;
  const id = draft.id?.trim() || availableId(slug(draft.name ?? ""), taken) || preset.id;
  const api =
    draft.api ?? (preset.api || (apis.includes("openai-responses") ? "openai-responses" : apis[0]));
  return { ...draft, name, id, api };
}

export function probeRequest(draft: ConnectionDraft, t: Labels): ProbeProviderRequest {
  const baseUrl = draft.baseUrl.trim();
  if (!validBaseUrl(baseUrl)) throw new Error(t.badUrl);
  if (!draft.api) throw new Error(t.badApi);
  const headers = headerValues(draft.headers, undefined, t);
  return {
    baseUrl,
    api: draft.api,
    authHeader: draft.authHeader,
    headers,
    apiKey: draft.key.trim() || undefined,
  };
}

export function createRequest(
  draft: ConnectionDraft,
  taken: ReadonlySet<string>,
  schema: CompatFieldInfo[],
  t: Labels,
  models: ImportProviderModelsRequest["models"] = [],
): CreateProviderRequest {
  const { apiKey, ...connection } = probeRequest(draft, t);
  const id = checkId(draft.id ?? "", t);
  if (taken.has(id)) throw new Error(t.duplicateId);
  const compat = compatValues(draft.compat, schema, t);
  return {
    ...connection,
    id,
    name: draft.name?.trim() || undefined,
    credential: apiKey ? { key: apiKey } : undefined,
    models,
    compat: Object.keys(compat).length ? compat : undefined,
  };
}

export function connectionPatch(
  draft: ConnectionDraft,
  provider: ProviderDetail,
  schema: CompatFieldInfo[],
  t: Labels,
): UpsertProviderRequest {
  const previous = provider.config;
  const custom = provider.kind === "custom";
  const empty = !provider.models.length;
  checkUrl(draft.baseUrl, custom && (empty || previous?.baseUrl !== undefined), t);
  if (custom && !previous?.oauth && (empty || previous?.api !== undefined) && !draft.api)
    throw new Error(t.badApi);
  const patch: UpsertProviderRequest = {};
  for (const key of ["name", "baseUrl", "api"] as const) {
    const value = draft[key]?.trim() ?? "";
    if (value !== (previous?.[key]?.trim() ?? "")) patch[key] = value || null;
  }
  if (draft.authHeader !== previous?.authHeader) patch.authHeader = draft.authHeader ?? null;
  const headers = headerValues(draft.headers, previous?.headers, t);
  if (!deepEqualJson(headers, previous?.headers ?? {}))
    patch.headers = Object.keys(headers).length ? headers : null;
  const compat = compatValues(draft.compat, schema, t);
  if (!deepEqualJson(compat, previous?.compat ?? {}))
    patch.compat = Object.keys(compat).length ? compat : null;
  return patch;
}

export function selectModels(
  result: readonly { id: string; exists: boolean }[],
  selected: ReadonlySet<string>,
  select: boolean,
) {
  const next = new Set(selected);
  for (const model of result) {
    if (model.exists) continue;
    if (select) next.add(model.id);
    else next.delete(model.id);
  }
  return next;
}

export function importEntries(
  models: ProbeProviderResponse["models"],
  selected: ReadonlySet<string>,
  api?: string,
): ImportProviderModelsRequest["models"] {
  return models
    .filter((model) => !model.exists && selected.has(model.id))
    .map(({ exists: _exists, ...model }) => (api ? { ...model, api } : model));
}
