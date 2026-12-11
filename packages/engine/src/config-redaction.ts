import {
  type EngineSettings,
  isMcpOverrideEntry,
  type McpServerEntryInput,
  type ModelEntryConfig,
  type ModelEntryConfigPayload,
  type ModelOverrideConfig,
  type ModelOverrideConfigPayload,
  type ModelsConfig,
  type ModelsConfigInput,
  mergeRedactedHeaders,
  mergeRedactedRecord,
  type ProviderConfig,
  type ProviderConfigPayload,
  REDACTED_SECRET,
  redactEnvMap,
  redactHeaders,
  redactSecretValue,
  resolveRedactedSecret,
} from "@eevee/protocol";

function hasUrlCredentials(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.username !== "" || parsed.password !== "";
}

export function redactEngineSettings(settings: EngineSettings): EngineSettings {
  if (settings.proxy === undefined || !hasUrlCredentials(settings.proxy.url)) return settings;
  return { ...settings, proxy: { ...settings.proxy, url: REDACTED_SECRET } };
}

export function restoreEngineSettings(
  incoming: EngineSettings,
  existing: EngineSettings,
): EngineSettings {
  if (incoming.proxy === undefined) return incoming;
  const url = resolveRedactedSecret(incoming.proxy.url, existing.proxy?.url);
  if (url === undefined) {
    const { proxy: _dropped, ...rest } = incoming;
    return rest;
  }
  return { ...incoming, proxy: { ...incoming.proxy, url } };
}

export function redactMcpServerEntry<T extends McpServerEntryInput>(entry: T): T {
  const clone = structuredClone(entry);
  if ("headers" in clone && clone.headers !== undefined) {
    clone.headers = redactHeaders(clone.headers);
  }
  if ("env" in clone && clone.env !== undefined) {
    clone.env = redactEnvMap(clone.env);
  }
  return clone;
}

export function redactMcpServerMap<T extends McpServerEntryInput>(
  servers: Readonly<Record<string, T>>,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [name, entry] of Object.entries(servers)) {
    out[name] = redactMcpServerEntry(entry);
  }
  return out;
}

export function restoreMcpServerEntry<T extends McpServerEntryInput>(
  incoming: T,
  existing?: McpServerEntryInput,
): T {
  const clone = structuredClone(incoming);

  if ("headers" in clone && clone.headers !== undefined) {
    const existingHeaders =
      existing !== undefined && "headers" in existing ? existing.headers : undefined;
    const restored = mergeRedactedHeaders(clone.headers, existingHeaders);
    if (restored === undefined || Object.keys(restored).length === 0) {
      delete clone.headers;
    } else {
      clone.headers = restored;
    }
  }

  if ("env" in clone && clone.env !== undefined) {
    const existingEnv = existing !== undefined && "env" in existing ? existing.env : undefined;
    const restored = mergeRedactedRecord(clone.env, existingEnv);
    if (restored === undefined || Object.keys(restored).length === 0) {
      delete clone.env;
    } else {
      clone.env = restored;
    }
  }

  return clone;
}

export function restoreMcpServerMap<T extends McpServerEntryInput>(
  incoming: Readonly<Record<string, T>>,
  existing: Readonly<Record<string, McpServerEntryInput>>,
  fallback?: Readonly<Record<string, McpServerEntryInput>>,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [name, entry] of Object.entries(incoming)) {
    const existingEntry = Object.hasOwn(existing, name) ? existing[name] : undefined;
    const baseEntry =
      existingEntry !== undefined && !isMcpOverrideEntry(existingEntry)
        ? existingEntry
        : fallback !== undefined && Object.hasOwn(fallback, name)
          ? fallback[name]
          : existingEntry;
    out[name] = restoreMcpServerEntry(entry, baseEntry);
  }
  return out;
}

function toModelEntryPayload(model: ModelEntryConfig, redact: boolean): ModelEntryConfigPayload {
  const { input, headers, ...rest } = structuredClone(model);
  const nextHeaders =
    headers === undefined ? undefined : redact ? redactHeaders(headers) : { ...headers };
  return {
    ...rest,
    ...(input === undefined ? {} : { input: [...input] }),
    ...(nextHeaders === undefined ? {} : { headers: nextHeaders }),
  };
}

function toModelOverridePayload(
  override: ModelOverrideConfig,
  redact: boolean,
): ModelOverrideConfigPayload {
  const { input, headers, ...rest } = structuredClone(override);
  const nextHeaders =
    headers === undefined ? undefined : redact ? redactHeaders(headers) : { ...headers };
  return {
    ...rest,
    ...(input === undefined ? {} : { input: [...input] }),
    ...(nextHeaders === undefined ? {} : { headers: nextHeaders }),
  };
}

function toProviderPayload(provider: ProviderConfig, redact: boolean): ProviderConfigPayload {
  const { apiKey, headers, models, modelOverrides, ...rest } = structuredClone(provider);
  const nextApiKey = apiKey === undefined ? undefined : redact ? redactSecretValue(apiKey) : apiKey;
  const nextHeaders =
    headers === undefined ? undefined : redact ? redactHeaders(headers) : { ...headers };
  const nextModels = models?.map((model) => toModelEntryPayload(model, redact));
  const nextOverrides =
    modelOverrides === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(modelOverrides).map(([modelId, override]) => [
            modelId,
            toModelOverridePayload(override, redact),
          ]),
        );

  return {
    ...rest,
    ...(nextApiKey === undefined ? {} : { apiKey: nextApiKey }),
    ...(nextHeaders === undefined ? {} : { headers: nextHeaders }),
    ...(nextModels === undefined ? {} : { models: nextModels }),
    ...(nextOverrides === undefined ? {} : { modelOverrides: nextOverrides }),
  };
}

export function toModelsConfigInput(config: ModelsConfig): ModelsConfigInput {
  const providers: Record<string, ProviderConfigPayload> = {};
  for (const [providerId, provider] of Object.entries(config.providers)) {
    providers[providerId] = toProviderPayload(provider, false);
  }
  return { providers };
}

export function redactModelsConfig(config: ModelsConfig): ModelsConfigInput {
  const providers: Record<string, ProviderConfigPayload> = {};
  for (const [providerId, provider] of Object.entries(config.providers)) {
    providers[providerId] = toProviderPayload(provider, true);
  }
  return { providers };
}

function restoreHeadersField<T extends { headers?: Record<string, string> }>(
  target: T,
  existingHeaders: Readonly<Record<string, string>> | undefined,
): void {
  if (target.headers === undefined) return;
  const restored = mergeRedactedHeaders(target.headers, existingHeaders);
  if (restored === undefined || Object.keys(restored).length === 0) {
    delete target.headers;
  } else {
    target.headers = restored;
  }
}

export function restoreModelsConfig(
  incoming: ModelsConfigInput,
  existing?: ModelsConfig,
): ModelsConfig {
  const providers: Record<string, ProviderConfig> = {};
  const existingProviders = existing?.providers;

  for (const [providerId, rawProvider] of Object.entries(incoming.providers ?? {})) {
    const provider = structuredClone(rawProvider);
    const existingProvider =
      existingProviders !== undefined && Object.hasOwn(existingProviders, providerId)
        ? existingProviders[providerId]
        : undefined;

    if (provider.apiKey !== undefined) {
      const restoredKey = resolveRedactedSecret(provider.apiKey, existingProvider?.apiKey);
      if (restoredKey === undefined) {
        delete provider.apiKey;
      } else {
        provider.apiKey = restoredKey;
      }
    }

    restoreHeadersField(provider, existingProvider?.headers);

    if (provider.models !== undefined) {
      const existingModelsById = new Map(
        (existingProvider?.models ?? []).map((entry) => [entry.id, entry]),
      );
      for (const model of provider.models) {
        restoreHeadersField(model, existingModelsById.get(model.id)?.headers);
      }
    }

    if (provider.modelOverrides !== undefined) {
      const existingOverrides = existingProvider?.modelOverrides;
      for (const [modelId, override] of Object.entries(provider.modelOverrides)) {
        const existingOverride =
          existingOverrides !== undefined && Object.hasOwn(existingOverrides, modelId)
            ? existingOverrides[modelId]
            : undefined;
        restoreHeadersField(override, existingOverride?.headers);
      }
    }

    providers[providerId] = provider;
  }

  return { providers };
}
