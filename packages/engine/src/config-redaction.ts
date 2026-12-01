import { isMcpServerOverride } from "@earendil-works/pi-mcp";
import { isRecord } from "@eevee/agent";
import {
  mergeRedactedHeaders,
  mergeRedactedRecord,
  redactEnvMap,
  redactHeaders,
  redactSecretValue,
  resolveRedactedSecret,
} from "@eevee/protocol";

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  for (const entry of Object.values(value)) {
    if (typeof entry !== "string") return false;
  }
  return true;
}

export function redactMcpServerEntry<T>(entry: T): T {
  const clone = structuredClone(entry);
  if (!isRecord(clone)) return clone;
  const record: Record<string, unknown> = clone;
  if (isStringRecord(record.headers)) {
    record.headers = redactHeaders(record.headers);
  }
  if (isStringRecord(record.env)) {
    record.env = redactEnvMap(record.env);
  }
  if (isRecord(record.oauth) && typeof record.oauth.clientSecret === "string") {
    record.oauth = {
      ...record.oauth,
      clientSecret: redactSecretValue(record.oauth.clientSecret),
    };
  }
  return clone;
}

export function redactMcpServerMap<T>(servers: Readonly<Record<string, T>>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [name, entry] of Object.entries(servers)) {
    out[name] = redactMcpServerEntry(entry);
  }
  return out;
}

export function restoreMcpServerEntry<T>(incoming: T, existing?: unknown): T {
  const clone = structuredClone(incoming);
  if (!isRecord(clone)) return clone;
  const record: Record<string, unknown> = clone;
  const existingRec = isRecord(existing) ? existing : undefined;

  if (isStringRecord(record.headers)) {
    const existingHeaders = isStringRecord(existingRec?.headers) ? existingRec.headers : undefined;
    const restored = mergeRedactedHeaders(record.headers, existingHeaders);
    if (restored === undefined || Object.keys(restored).length === 0) {
      delete record.headers;
    } else {
      record.headers = restored;
    }
  }

  if (isStringRecord(record.env)) {
    const existingEnv = isStringRecord(existingRec?.env) ? existingRec.env : undefined;
    const restored = mergeRedactedRecord(record.env, existingEnv);
    if (restored === undefined || Object.keys(restored).length === 0) {
      delete record.env;
    } else {
      record.env = restored;
    }
  }

  if (isRecord(record.oauth) && typeof record.oauth.clientSecret === "string") {
    const existingOAuth = isRecord(existingRec?.oauth) ? existingRec.oauth : undefined;
    const existingSecret =
      typeof existingOAuth?.clientSecret === "string" ? existingOAuth.clientSecret : undefined;
    const restoredSecret = resolveRedactedSecret(record.oauth.clientSecret, existingSecret);
    const nextOAuth = { ...record.oauth };
    if (restoredSecret === undefined) {
      delete nextOAuth.clientSecret;
    } else {
      nextOAuth.clientSecret = restoredSecret;
    }
    if (Object.keys(nextOAuth).length === 0) {
      delete record.oauth;
    } else {
      record.oauth = nextOAuth;
    }
  }

  return clone;
}

export function restoreMcpServerMap(
  incoming: Readonly<Record<string, unknown>>,
  existing: Readonly<Record<string, unknown>>,
  fallback?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(incoming)) {
    const existingEntry = Object.hasOwn(existing, name) ? existing[name] : undefined;
    const baseEntry =
      existingEntry !== undefined &&
      !(isRecord(existingEntry) && isMcpServerOverride(existingEntry))
        ? existingEntry
        : fallback !== undefined && Object.hasOwn(fallback, name)
          ? fallback[name]
          : existingEntry;
    out[name] = restoreMcpServerEntry(entry, baseEntry);
  }
  return out;
}

export function redactModelsConfig<T extends Record<string, unknown>>(config: T): T {
  const clone = structuredClone(config);
  if (!isRecord(clone) || !isRecord(clone.providers)) return clone;
  for (const rawProvider of Object.values(clone.providers)) {
    if (!isRecord(rawProvider)) continue;
    if (typeof rawProvider.apiKey === "string") {
      rawProvider.apiKey = redactSecretValue(rawProvider.apiKey);
    }
    if (isStringRecord(rawProvider.headers)) {
      rawProvider.headers = redactHeaders(rawProvider.headers);
    }
    if (Array.isArray(rawProvider.models)) {
      for (const model of rawProvider.models) {
        if (isRecord(model) && isStringRecord(model.headers)) {
          model.headers = redactHeaders(model.headers);
        }
      }
    }
    if (isRecord(rawProvider.modelOverrides)) {
      for (const override of Object.values(rawProvider.modelOverrides)) {
        if (isRecord(override) && isStringRecord(override.headers)) {
          override.headers = redactHeaders(override.headers);
        }
      }
    }
  }
  return clone;
}

export function restoreModelsConfig(
  incoming: Record<string, unknown>,
  existing?: Record<string, unknown>,
): Record<string, unknown> {
  const clone = structuredClone(incoming);
  if (!isRecord(clone) || !isRecord(clone.providers)) return clone;
  const existingProviders = isRecord(existing?.providers) ? existing.providers : undefined;

  for (const [providerId, rawProvider] of Object.entries(clone.providers)) {
    if (!isRecord(rawProvider)) continue;
    const existingProvider =
      existingProviders !== undefined &&
      Object.hasOwn(existingProviders, providerId) &&
      isRecord(existingProviders[providerId])
        ? existingProviders[providerId]
        : undefined;

    if (typeof rawProvider.apiKey === "string") {
      const existingApiKey =
        typeof existingProvider?.apiKey === "string" ? existingProvider.apiKey : undefined;
      const restoredKey = resolveRedactedSecret(rawProvider.apiKey, existingApiKey);
      if (restoredKey === undefined) {
        delete rawProvider.apiKey;
      } else {
        rawProvider.apiKey = restoredKey;
      }
    }

    if (isStringRecord(rawProvider.headers)) {
      const existingHeaders = isStringRecord(existingProvider?.headers)
        ? existingProvider.headers
        : undefined;
      const restoredHeaders = mergeRedactedHeaders(rawProvider.headers, existingHeaders);
      if (restoredHeaders === undefined || Object.keys(restoredHeaders).length === 0) {
        delete rawProvider.headers;
      } else {
        rawProvider.headers = restoredHeaders;
      }
    }

    if (Array.isArray(rawProvider.models)) {
      const existingModelsById = new Map<string, Record<string, unknown>>();
      if (Array.isArray(existingProvider?.models)) {
        for (const entry of existingProvider.models) {
          if (isRecord(entry) && typeof entry.id === "string") {
            existingModelsById.set(entry.id, entry);
          }
        }
      }
      for (const model of rawProvider.models) {
        if (!isRecord(model) || !isStringRecord(model.headers)) continue;
        const existingModel =
          typeof model.id === "string" ? existingModelsById.get(model.id) : undefined;
        const existingHeaders = isStringRecord(existingModel?.headers)
          ? existingModel.headers
          : undefined;
        const restoredHeaders = mergeRedactedHeaders(model.headers, existingHeaders);
        if (restoredHeaders === undefined || Object.keys(restoredHeaders).length === 0) {
          delete model.headers;
        } else {
          model.headers = restoredHeaders;
        }
      }
    }

    if (isRecord(rawProvider.modelOverrides)) {
      const existingOverrides = isRecord(existingProvider?.modelOverrides)
        ? existingProvider.modelOverrides
        : undefined;
      for (const [modelId, override] of Object.entries(rawProvider.modelOverrides)) {
        if (!isRecord(override) || !isStringRecord(override.headers)) continue;
        const existingOverride =
          existingOverrides !== undefined &&
          Object.hasOwn(existingOverrides, modelId) &&
          isRecord(existingOverrides[modelId])
            ? existingOverrides[modelId]
            : undefined;
        const existingHeaders = isStringRecord(existingOverride?.headers)
          ? existingOverride.headers
          : undefined;
        const restoredHeaders = mergeRedactedHeaders(override.headers, existingHeaders);
        if (restoredHeaders === undefined || Object.keys(restoredHeaders).length === 0) {
          delete override.headers;
        } else {
          override.headers = restoredHeaders;
        }
      }
    }
  }

  return clone;
}
