import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Api,
  type AuthContext,
  type ClientIdentity,
  clampThinkingLevel,
  createModels,
  type Model,
  type Models,
  type ModelsRefreshResult,
  type ModelThinkingLevel,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { ModelsConfigDiagnostic, ModelChoice as ProtocolModelChoice } from "@eevee/protocol";
import { isEnoent, isRecord } from "../shared/guards.ts";
import { expandHome } from "../shared/paths.ts";
import { REQUEST_AUTH_HEADER_NAMES } from "./auth-headers.ts";
import { AuthStorage } from "./auth-storage.ts";
import {
  type LenientModelsConfigParseResult,
  type ModelsConfig,
  parseModelsConfig,
  parseModelsConfigLenient,
} from "./model-config.ts";
import { FileModelsStore } from "./models-store.ts";
import { composeProviders, composeProvidersLenient } from "./provider-composer.ts";

export const AUTH_FILE = "auth.json";
export const MODELS_FILE = "models.json";
export const MODELS_STORE_FILE = "models-store.json";

export type ModelChoice = Readonly<ProtocolModelChoice>;
export type { ModelsConfigDiagnostic };

export type ModelRuntimeOptions = {
  readonly dir: string;
  /** Fully replaces `process.env` for auth and `models.json` value resolution when present. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly identity?: ClientIdentity;
  readonly strict?: boolean;
};

export type ResolvedModelChoice = {
  readonly model: Model<Api>;
  readonly thinkingLevel?: ModelThinkingLevel;
};

export type ProviderAuthSummary = {
  readonly configured: boolean;
  readonly source?: string;
  readonly type?: "api_key" | "oauth";
  readonly preview?: string;
  readonly accountLabel?: string;
  readonly expiresAt?: number;
};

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

type ComposedRuntimeState = {
  readonly config: ModelsConfig;
  readonly models: MutableModels;
  readonly diagnostics: ModelsConfigDiagnostic[];
};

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
  #config: ModelsConfig;
  #models: MutableModels;
  #pendingModels?: MutableModels;
  #diagnostics: ModelsConfigDiagnostic[];
  #reloadChain: Promise<void> = Promise.resolve();

  private constructor(options: ModelRuntimeOptions, loaded: LenientModelsConfigParseResult) {
    this.dir = options.dir;
    this.credentials = new AuthStorage(join(options.dir, AUTH_FILE), options.env);
    this.modelsStore = new FileModelsStore(join(options.dir, MODELS_STORE_FILE));
    this.#env = options.env;
    this.#identity = options.identity;
    this.#authContext = runtimeAuthContext(options.env);
    this.#strict = options.strict ?? false;
    const composed = this.composeState(loaded, this.#strict);
    this.#config = composed.config;
    this.#models = composed.models;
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

  async reload(options?: { readonly strict?: boolean }): Promise<void> {
    const run = this.#reloadChain.then(() => this.#runReload(options));
    this.#reloadChain = run.catch(() => undefined);
    return run;
  }

  async #runReload(options?: { readonly strict?: boolean }): Promise<void> {
    const strict = options?.strict ?? this.#strict;
    const loaded = await readModelsConfig(join(this.dir, MODELS_FILE), strict);
    if (!strict && loaded.fatal) {
      this.#diagnostics = [...loaded.diagnostics];
      return;
    }
    const next = this.composeState(loaded, strict);
    this.#pendingModels = next.models;
    try {
      await this.hydrateStoredCatalogs();
    } finally {
      this.#pendingModels = undefined;
    }
    this.#config = next.config;
    this.#models = next.models;
    this.#diagnostics = next.diagnostics;
  }

  async hydrateStoredCatalogs(): Promise<ModelsRefreshResult> {
    return (this.#pendingModels ?? this.#models).refresh({ allowNetwork: false });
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

  resolveChoice(choice: ModelChoice): ResolvedModelChoice | undefined {
    const model = this.resolveModel(choice);
    if (!model) return undefined;
    if (choice.thinkingLevel === undefined) return { model };
    return { model, thinkingLevel: clampThinkingLevel(model, choice.thinkingLevel) };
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

  private composeState(
    loaded: LenientModelsConfigParseResult,
    strict: boolean,
  ): ComposedRuntimeState {
    if (strict) {
      const providers = composeProviders(loaded.config, { env: this.#env });
      return {
        config: loaded.config,
        models: this.buildModels(providers),
        diagnostics: [],
      };
    }
    const composed = composeProvidersLenient(loaded.config, { env: this.#env });
    return {
      config: composed.validConfig,
      models: this.buildModels(composed.providers),
      diagnostics: [...loaded.diagnostics, ...composed.diagnostics],
    };
  }
}
