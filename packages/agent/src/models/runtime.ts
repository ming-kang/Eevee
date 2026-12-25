import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Api,
  type AuthContext,
  type ClientIdentity,
  createModels,
  type Model,
  type ModelAuth,
  type Models,
  type ModelsRefreshResult,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { ModelsConfigDiagnostic, ModelChoice as ProtocolModelChoice } from "@eevee/protocol";
import { isEnoent, isRecord } from "../shared/guards.ts";
import { expandHome } from "../shared/paths.ts";
import { REQUEST_AUTH_HEADER_NAMES } from "./auth-headers.ts";
import { AuthStorage } from "./auth-storage.ts";
import { getBuiltinProviderInfo } from "./catalog.ts";
import {
  type LenientModelsConfigParseResult,
  type ModelsConfig,
  type ProviderConfig,
  parseModelsConfig,
  parseModelsConfigLenient,
} from "./model-config.ts";
import { type ModelsMutation, mutateModelsJson, writeModelsJsonFile } from "./models-json-store.ts";
import { FileModelsStore } from "./models-store.ts";
import { withConfigHeaders, wrapApiKeyAuth } from "./provider-auth.ts";
import { type PreparedModelsConfig, prepareModelsConfig } from "./provider-composer.ts";
import { RemoteCatalogs } from "./remote-catalogs.ts";

const AUTH_FILE = "auth.json";
const MODELS_FILE = "models.json";
const MODELS_STORE_FILE = "models-store.json";

export type ModelChoice = Readonly<ProtocolModelChoice>;

type ModelRuntimeOptions = {
  readonly dir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly identity?: ClientIdentity;
  readonly strict?: boolean;
  readonly fetch?: typeof globalThis.fetch;
  readonly onPublished?: (models: Models) => void;
};

type CredentialChange = (models: Models) => Promise<void>;

type ProviderAuthSummary = {
  readonly configured: boolean;
  readonly hasStored: boolean;
  readonly source?: string;
  readonly type?: "api_key" | "oauth";
  readonly preview?: string;
  readonly accountLabel?: string;
  readonly expiresAt?: number;
};

let rawBuiltinProviders: ReadonlyMap<string, Provider> | undefined;

function rawBuiltinProvider(providerId: string): Provider | undefined {
  rawBuiltinProviders ??= new Map(builtinProviders().map((provider) => [provider.id, provider]));
  return rawBuiltinProviders.get(providerId);
}

function runtimeAuthContext(env?: Readonly<Record<string, string | undefined>>): AuthContext {
  return {
    env: async (name) => {
      if (env) return env[name];
      const value = process.env[name];
      return value === undefined || value === "" ? undefined : value;
    },
    fileExists: async (path) => {
      try {
        await access(expandHome(path));
        return true;
      } catch {
        return false;
      }
    },
  };
}

async function readModelsConfig(
  filePath: string,
  strict: boolean,
): Promise<LenientModelsConfigParseResult> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return { config: { providers: {} }, diagnostics: [], fatal: false };
    }
    throw error;
  }
  if (strict) {
    return { config: parseModelsConfig(text), diagnostics: [], fatal: false };
  }
  return parseModelsConfigLenient(text);
}

function maskSecret(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function accountLabel(credential: unknown): string | undefined {
  if (!isRecord(credential)) return undefined;
  for (const key of ["accountLabel", "email", "accountId", "account", "user", "name"]) {
    const value = credential[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

export class ModelRuntime {
  readonly dir: string;
  readonly credentials: AuthStorage;
  readonly modelsStore: FileModelsStore;

  readonly #env?: Readonly<Record<string, string | undefined>>;
  readonly #identity?: ClientIdentity;
  readonly #authContext: AuthContext;
  readonly #strict: boolean;
  readonly #remoteCatalogs: RemoteCatalogs;
  #config: ModelsConfig;
  #models: MutableModels;
  #diagnostics: readonly ModelsConfigDiagnostic[];
  #reloadChain: Promise<void> = Promise.resolve();
  readonly #onPublished?: (models: Models) => void;

  private constructor(options: ModelRuntimeOptions, loaded: LenientModelsConfigParseResult) {
    this.dir = options.dir;
    this.#onPublished = options.onPublished;
    this.credentials = new AuthStorage(join(options.dir, AUTH_FILE), options.env);
    this.modelsStore = new FileModelsStore(join(options.dir, MODELS_STORE_FILE));
    this.#env = options.env;
    this.#identity = options.identity;
    this.#authContext = runtimeAuthContext(options.env);
    this.#strict = options.strict ?? false;
    this.#remoteCatalogs = new RemoteCatalogs(options.fetch);
    const composed = this.#prepare(loaded, this.#strict);
    this.#config = composed.config;
    this.#models = this.buildModels(composed.providers);
    this.#diagnostics = composed.diagnostics;
  }

  static async open(options: ModelRuntimeOptions): Promise<ModelRuntime> {
    const loaded = await readModelsConfig(join(options.dir, MODELS_FILE), options.strict ?? false);
    const runtime = new ModelRuntime(options, loaded);
    await runtime.hydrateStoredCatalogs();
    return runtime;
  }

  models(): Models {
    return this.#models;
  }

  config(): ModelsConfig {
    return this.#config;
  }

  configDiagnostics(): readonly ModelsConfigDiagnostic[] {
    return this.#diagnostics;
  }

  #serialize<T>(change: () => Promise<T>): Promise<T> {
    const run = this.#reloadChain.then(change);
    this.#reloadChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  reload(options?: { readonly strict?: boolean }): Promise<void> {
    return this.#serialize(async () => {
      const strict = options?.strict ?? this.#strict;
      const loaded = await readModelsConfig(join(this.dir, MODELS_FILE), strict);
      if (!strict && loaded.fatal) {
        this.#diagnostics = loaded.diagnostics;
        return;
      }
      await this.#install(this.#prepare(loaded, strict));
    });
  }

  editConfig<T>(edit: ModelsMutation<T>, changeCredential?: CredentialChange): Promise<T> {
    return this.#serialize(async () => {
      const { value } = await mutateModelsJson(join(this.dir, MODELS_FILE), edit, {
        env: this.#env,
        remoteCatalogs: this.#remoteCatalogs,
        apply: (prepared) => this.#install(prepared, changeCredential),
      });
      return value;
    });
  }

  replaceConfig(
    build: (current: ModelsConfig | undefined) => ModelsConfig,
    transaction?: { stage(text: string): void; commit(): void },
  ): Promise<void> {
    return this.#serialize(async () => {
      await writeModelsJsonFile(join(this.dir, MODELS_FILE), build, {
        env: this.#env,
        remoteCatalogs: this.#remoteCatalogs,
        stage: transaction?.stage,
        apply: (prepared) => this.#install(prepared, transaction?.commit),
      });
    });
  }

  async #install(
    prepared: PreparedModelsConfig,
    beforePublish?: (models: Models) => void | Promise<void>,
  ): Promise<void> {
    const models = this.buildModels(prepared.providers);
    await this.hydrateStoredCatalogs(models);
    const pending = beforePublish?.(models);
    if (pending) await pending;
    this.#config = prepared.config;
    this.#models = models;
    this.#diagnostics = prepared.diagnostics;
    try {
      this.#onPublished?.(models);
    } catch {}
  }

  async hydrateStoredCatalogs(models = this.#models): Promise<ModelsRefreshResult> {
    return models.refresh({ allowNetwork: false });
  }

  async getProbeAuth(
    providerId: string,
    draft: Pick<ProviderConfig, "apiKey" | "headers" | "authHeader">,
    signal?: AbortSignal,
  ): Promise<ModelAuth> {
    const saved = this.#config.providers[providerId];
    const config = {
      ...(saved?.apiKey === undefined ? {} : { apiKey: saved.apiKey }),
      headers: draft.headers ?? saved?.headers,
      authHeader: draft.authHeader ?? saved?.authHeader,
    };
    const template = rawBuiltinProvider(providerId) ?? this.#models.getProvider(providerId);
    const apiKeyConfig = saved?.apiKey === undefined ? {} : { apiKey: saved.apiKey };
    const result = template
      ? await this.getUnwrappedProbeAuth(template, providerId, apiKeyConfig, draft.apiKey, signal)
      : undefined;
    const fallback = draft.apiKey === undefined ? {} : { apiKey: draft.apiKey };
    return withConfigHeaders(result?.auth ?? fallback, config, this.#env);
  }

  private async getUnwrappedProbeAuth(
    template: Provider,
    providerId: string,
    apiKeyConfig: Pick<ProviderConfig, "apiKey">,
    apiKey: string | undefined,
    signal: AbortSignal | undefined,
  ) {
    const unwrapped: Provider = {
      ...template,
      id: providerId,
      auth: {
        apiKey: wrapApiKeyAuth(template.auth.apiKey, apiKeyConfig, this.#env),
        ...(template.auth.oauth === undefined ? {} : { oauth: template.auth.oauth }),
      },
    };
    const models = createModels({
      credentials: this.credentials,
      authContext: this.#authContext,
    });
    models.setProvider(unwrapped);
    return models.getAuth(providerId, { apiKey, signal });
  }

  async getAuthSummary(providerId: string): Promise<ProviderAuthSummary> {
    const [stored, check] = await Promise.all([
      this.credentials.read(providerId),
      this.#models.checkAuth(providerId),
    ]);
    const resolved =
      check && stored?.type !== "oauth" ? await this.#models.getAuth(providerId) : undefined;
    let secret = stored?.type === "api_key" ? stored.key : resolved?.auth.apiKey;
    if (!secret && stored?.type === "oauth") secret = stored.access;
    if (!secret) {
      const headers = resolved?.auth.headers ?? {};
      const authorization = Object.entries(headers).find(([name]) =>
        REQUEST_AUTH_HEADER_NAMES.has(name.toLowerCase()),
      )?.[1];
      if (typeof authorization === "string") secret = authorization.replace(/^Bearer\s+/i, "");
    }
    const source = stored
      ? "auth.json"
      : check?.source === "models.json"
        ? "models.json"
        : (check?.source ?? resolved?.source);
    const type = stored?.type ?? check?.type;
    const preview = maskSecret(secret);
    const account = accountLabel(stored);
    return {
      configured: check !== undefined && (stored?.type === "oauth" || resolved !== undefined),
      hasStored: stored !== undefined,
      ...(source === undefined ? {} : { source }),
      ...(type === undefined ? {} : { type }),
      ...(preview === undefined ? {} : { preview }),
      ...(account === undefined ? {} : { accountLabel: account }),
      ...(stored?.type === "oauth" ? { expiresAt: stored.expires } : {}),
    };
  }

  resolveModel(ref: ModelRef): Model<Api> | undefined {
    return this.#models.getModel(ref.provider, ref.modelId);
  }

  builtinModel(ref: ModelRef): Model<Api> | undefined {
    return (
      this.#remoteCatalogs.getModel(ref.provider, ref.modelId) ??
      getBuiltinProviderInfo(ref.provider)?.models.find((model) => model.id === ref.modelId)
    );
  }

  private buildModels(providers: readonly Provider[]): MutableModels {
    const models = createModels({
      credentials: this.credentials,
      modelsStore: this.modelsStore,
      authContext: this.#authContext,
      ...(this.#identity === undefined ? {} : { identity: this.#identity }),
    });
    for (const provider of providers) {
      models.setProvider(provider);
    }
    return models;
  }

  #prepare(loaded: LenientModelsConfigParseResult, strict: boolean): PreparedModelsConfig {
    const prepared = prepareModelsConfig(loaded.config, {
      env: this.#env,
      remoteCatalogs: this.#remoteCatalogs,
      lenient: !strict,
    });
    return {
      ...prepared,
      diagnostics: [...loaded.diagnostics, ...prepared.diagnostics],
    };
  }
}
