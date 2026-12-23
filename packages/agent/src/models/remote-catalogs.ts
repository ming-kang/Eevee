import {
  type AnyModel,
  type Api,
  getModelType,
  type Model,
  type ModelsStoreEntry,
  PI_AI_VERSION,
  type Provider,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { isRecord } from "../shared/guards.ts";
import { isChatModel } from "./model-transform.ts";

const CATALOG_URL = "https://pi.dev/api/models/providers/";
const MODEL_TYPES = ["chat", "image", "classifier"];
const FRESH_MS = 4 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const NO_MODELS: readonly AnyModel[] = [];

function isCatalogModel(value: unknown): value is AnyModel {
  if (!isRecord(value)) return false;
  const type = value.type ?? "chat";
  return (
    typeof type === "string" &&
    MODEL_TYPES.includes(type) &&
    [value.id, value.name, value.api, value.baseUrl].every((field) => typeof field === "string") &&
    Array.isArray(value.input) &&
    isRecord(value.cost) &&
    (type !== "chat" ||
      (typeof value.contextWindow === "number" && typeof value.maxTokens === "number"))
  );
}

function parseCatalog(providerId: string, body: unknown): AnyModel[] {
  const models = Array.isArray(body) ? body.filter(isCatalogModel) : [];
  if (models.length === 0) throw new Error(`pi.dev returned no usable models for ${providerId}`);
  return models.map((model) => ({ ...model, provider: providerId }));
}

function mergeModels(shipped: readonly AnyModel[], remote: readonly AnyModel[]): AnyModel[] {
  const merged = new Map<string, AnyModel>();
  for (const model of [...shipped, ...remote]) {
    merged.set(`${getModelType(model)}\0${model.id}`, model);
  }
  return [...merged.values()];
}

export class RemoteCatalogs {
  readonly #fetch: typeof globalThis.fetch | undefined;
  readonly #models = new Map<string, readonly AnyModel[]>();

  constructor(fetch?: typeof globalThis.fetch) {
    this.#fetch = fetch;
  }

  getModel(providerId: string, modelId: string): Model<Api> | undefined {
    return this.#models
      .get(providerId)
      ?.find((model): model is Model<Api> => isChatModel(model) && model.id === modelId);
  }

  extend(provider: Provider): Provider {
    if (provider.refreshModels !== undefined) return provider;
    const shipped = provider.getAllModels?.() ?? provider.getModels();
    let cached:
      | {
          readonly remote: readonly AnyModel[];
          readonly all: readonly AnyModel[];
          readonly chat: readonly Model<Api>[];
        }
      | undefined;
    const current = () => {
      const remote = this.#models.get(provider.id) ?? NO_MODELS;
      if (cached?.remote !== remote) {
        const all = mergeModels(shipped, remote);
        cached = { remote, all, chat: all.filter(isChatModel) };
      }
      return cached;
    };
    return {
      ...provider,
      getModels: () => current().chat,
      getAllModels: () => current().all,
      refreshModelsAuth: "configured",
      refreshModels: (context) => this.#refresh(provider.id, context),
    };
  }

  #use(providerId: string, entry: ModelsStoreEntry | undefined): void {
    const newerThanShipped =
      (entry?.lastModified ?? 0) > (getBuiltinModelDataGeneratedAt() ?? Number.NEGATIVE_INFINITY);
    if (entry !== undefined && newerThanShipped) this.#models.set(providerId, entry.models);
    else this.#models.delete(providerId);
  }

  async #refresh(providerId: string, context: RefreshModelsContext): Promise<void> {
    const { stored } = context;
    const restored = await context.publish({ update: () => this.#use(providerId, stored) });
    if (!restored || !context.allowNetwork || context.signal.aborted) return;
    const age = Date.now() - (stored?.checkedAt ?? 0);
    if (!context.force && age < FRESH_MS) return;

    const entry = await this.#request(providerId, stored, context.signal);
    await context.publish({ persist: entry, update: () => this.#use(providerId, entry) });
  }

  async #request(
    providerId: string,
    stored: ModelsStoreEntry | undefined,
    signal: AbortSignal,
  ): Promise<ModelsStoreEntry> {
    const url = new URL(encodeURIComponent(providerId), CATALOG_URL);
    url.searchParams.set("types", MODEL_TYPES.join(","));
    // pi.dev picks the newest catalog this Pi version can read, and rejects anything but x.y.z.
    url.searchParams.set("pi-version", PI_AI_VERSION);
    const response = await (this.#fetch ?? globalThis.fetch)(url, {
      headers: {
        accept: "application/json",
        ...(stored?.etag === undefined ? {} : { "if-none-match": stored.etag }),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    const checkedAt = Date.now();
    if (response.status === 304 && stored !== undefined) return { ...stored, checkedAt };
    if (response.status === 404) return { models: [], checkedAt };
    if (!response.ok) throw new Error(`pi.dev returned HTTP ${response.status} for ${providerId}`);
    const etag = response.headers.get("etag");
    return {
      models: parseCatalog(providerId, await response.json()),
      lastModified: Date.parse(response.headers.get("last-modified") ?? "") || 0,
      checkedAt,
      ...(etag === null ? {} : { etag }),
    };
  }
}
