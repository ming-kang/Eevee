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
const FRESH_MS = 60 * 60_000;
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

type CatalogState = {
  remote: readonly AnyModel[];
  all: readonly AnyModel[];
  chat: readonly Model<Api>[];
};

export class RemoteCatalogs {
  readonly #fetch: typeof globalThis.fetch | undefined;
  readonly #states = new Map<string, CatalogState>();

  constructor(fetch?: typeof globalThis.fetch) {
    this.#fetch = fetch;
  }

  getModel(providerId: string, modelId: string): Model<Api> | undefined {
    return this.#states
      .get(providerId)
      ?.remote.find((model): model is Model<Api> => isChatModel(model) && model.id === modelId);
  }

  extend(provider: Provider): Provider {
    if (provider.refreshModels !== undefined) return provider;
    const shipped = provider.getAllModels?.() ?? provider.getModels();
    const shippedChat = shipped.filter(isChatModel);
    let state = this.#states.get(provider.id);
    if (state === undefined) {
      state = { remote: NO_MODELS, all: shipped, chat: shippedChat };
      this.#states.set(provider.id, state);
    }
    const catalog = state;
    const apply = (entry: ModelsStoreEntry | undefined): void => {
      const newerThanShipped =
        (entry?.lastModified ?? 0) > (getBuiltinModelDataGeneratedAt() ?? Number.NEGATIVE_INFINITY);
      const remote = entry !== undefined && newerThanShipped ? entry.models : NO_MODELS;
      catalog.remote = remote;
      catalog.all = remote === NO_MODELS ? shipped : mergeModels(shipped, remote);
      catalog.chat = remote === NO_MODELS ? shippedChat : catalog.all.filter(isChatModel);
    };
    return {
      ...provider,
      getModels: () => catalog.chat,
      getAllModels: () => catalog.all,
      refreshModelsAuth: "configured",
      refreshModels: async (context: RefreshModelsContext) => {
        const { stored } = context;
        if (!(await context.publish({ update: () => apply(stored) }))) return;
        if (!context.allowNetwork || context.signal.aborted) return;
        const age = Date.now() - (stored?.checkedAt ?? 0);
        if (!context.force && age < FRESH_MS) return;

        const entry = await this.#request(provider.id, stored, context.signal);
        await context.publish({ persist: entry, update: () => apply(entry) });
      },
    };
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
