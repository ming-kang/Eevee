import { resolve } from "node:path";
import { connectLocalEngine } from "@eevee/engine";
import type {
  EngineSettings,
  ModelChoice,
  ProjectSummary,
  ProviderSummary,
  ReadinessReport,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import type { Command } from "commander";
import { parseModelFlag, parseNonEmpty } from "../args.ts";
import { CliExitError, EXIT_ERROR, printResult, withSignalAbort } from "../command-helpers.ts";
import { type LoginUiStreams, runProviderLogin } from "../login-ui.ts";
import { createPromptReader, type PromptReader } from "../prompt-reader.ts";
import { formatReadinessIssues } from "./doctor.ts";

export type SetupFlags = {
  readonly provider?: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly oauth?: boolean;
  readonly routerModel?: string;
  readonly workerModel?: string;
  readonly workspace?: string;
  readonly title?: string;
  readonly json?: boolean;
};

export type SetupResult = {
  readonly provider?: {
    readonly id: string;
    readonly authMethod: "api_key" | "oauth" | "existing";
  };
  readonly settings: EngineSettings;
  readonly project?: ProjectSummary;
  readonly readiness: ReadinessReport;
};

type ValidatedSetupFlags = {
  readonly providerId?: string;
  readonly apiKey?: string;
  readonly routerModel?: ModelChoice;
  readonly workerModel?: ModelChoice;
  readonly workspace?: string;
  readonly title?: string;
};

function formatModelChoice(choice: ModelChoice | undefined): string {
  if (choice === undefined) return "(unset)";
  return `${choice.provider}/${choice.modelId}`;
}

export function formatSetupResult(result: SetupResult): string {
  const lines: string[] = [];
  if (result.provider !== undefined) {
    lines.push(`Provider: ${result.provider.id} (${result.provider.authMethod})`);
  }
  lines.push(`Router model: ${formatModelChoice(result.settings.models?.router)}`);
  lines.push(`Worker model: ${formatModelChoice(result.settings.models?.worker)}`);
  if (result.project !== undefined) {
    lines.push(
      `Project: ${result.project.id} (${result.project.title}) — ${result.project.workspaces.join(", ")}`,
    );
  }
  lines.push("", ...formatReadinessIssues(result.readiness.issues));
  return lines.join("\n");
}

function validateSetupFlags(options: SetupFlags, env: NodeJS.ProcessEnv): ValidatedSetupFlags {
  if (options.apiKey !== undefined && options.apiKeyEnv !== undefined) {
    throw new Error("Cannot combine --api-key and --api-key-env");
  }
  if (options.oauth && (options.apiKey !== undefined || options.apiKeyEnv !== undefined)) {
    throw new Error("Cannot combine --oauth with --api-key or --api-key-env");
  }
  if (
    (options.apiKey !== undefined || options.apiKeyEnv !== undefined || options.oauth) &&
    options.provider === undefined
  ) {
    throw new Error("--provider is required when passing --api-key, --api-key-env, or --oauth");
  }
  if (options.title !== undefined && options.workspace === undefined) {
    throw new Error("--workspace is required when passing --title");
  }

  const providerId =
    options.provider === undefined ? undefined : parseNonEmpty(options.provider, "--provider");

  let apiKey: string | undefined;
  if (options.apiKey !== undefined) {
    apiKey = parseNonEmpty(options.apiKey, "--api-key");
  } else if (options.apiKeyEnv !== undefined) {
    const varName = parseNonEmpty(options.apiKeyEnv, "--api-key-env").trim();
    const envVal = env[varName];
    if (envVal === undefined || envVal.trim().length === 0) {
      throw new Error(`Environment variable "${varName}" is not set or empty`);
    }
    apiKey = envVal.trim();
  }

  const routerModel =
    options.routerModel === undefined
      ? undefined
      : parseModelFlag(options.routerModel, "--router-model");
  const workerModel =
    options.workerModel === undefined
      ? undefined
      : parseModelFlag(options.workerModel, "--worker-model");
  const workspace =
    options.workspace === undefined
      ? undefined
      : resolve(parseNonEmpty(options.workspace, "--workspace"));
  const title = options.title === undefined ? undefined : parseNonEmpty(options.title, "--title");

  return {
    ...(providerId === undefined ? {} : { providerId }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(routerModel === undefined ? {} : { routerModel }),
    ...(workerModel === undefined ? {} : { workerModel }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(title === undefined ? {} : { title }),
  };
}

async function authenticateInteractiveProvider(options: {
  readonly client: EeveeClient;
  readonly providers: readonly ProviderSummary[];
  readonly prompt: PromptReader;
  readonly stdout: NodeJS.WritableStream;
  readonly streams?: LoginUiStreams;
  readonly signal: AbortSignal;
}): Promise<SetupResult["provider"]> {
  const alreadyConfigured = options.providers.filter((provider) => provider.configured);
  options.stdout.write("Eevee initial setup\n");
  if (alreadyConfigured.length > 0) {
    options.stdout.write(
      `Configured providers: ${alreadyConfigured.map((provider) => provider.id).join(", ")}\n`,
    );
  } else {
    options.stdout.write("No providers are configured yet.\n");
  }

  const providerPrompt =
    alreadyConfigured.length > 0
      ? "Provider ID to authenticate (press Enter to skip): "
      : "Provider ID to authenticate (e.g. anthropic, openai): ";
  const chosenProviderId = (await options.prompt.question(providerPrompt, options.signal)).trim();
  if (chosenProviderId.length === 0) return undefined;

  const found = options.providers.find((provider) => provider.id === chosenProviderId);
  if (found === undefined) {
    throw new Error(`Unknown provider "${chosenProviderId}"`);
  }

  let useOAuth = false;
  if (found.authMethods.oauth && found.authMethods.apiKey) {
    options.stdout.write(`Authentication method for ${found.name}:\n  1) API key\n  2) OAuth\n`);
    const choice = (await options.prompt.question("Select [1/2]: ", options.signal)).trim();
    useOAuth = choice === "2" || choice.toLowerCase() === "oauth";
  } else if (found.authMethods.oauth && !found.authMethods.apiKey) {
    useOAuth = true;
  }

  if (useOAuth) {
    const completed = await runProviderLogin({
      client: options.client,
      providerId: found.id,
      oauth: true,
      signal: options.signal,
      streams: options.streams,
      prompt: options.prompt,
    });
    if (completed === undefined) {
      throw new Error("OAuth login cancelled");
    }
    return { id: found.id, authMethod: "oauth" };
  }

  const secret = (
    await options.prompt.readSecretLine(`Enter API key for ${found.name}: `, options.signal)
  ).trim();
  if (secret.length === 0) {
    throw new Error("API key must not be empty");
  }
  await options.client.setProviderApiKey(found.id, { key: secret }, options.signal);
  return { id: found.id, authMethod: "api_key" };
}

async function authenticateFlaggedProvider(options: {
  readonly client: EeveeClient;
  readonly parsed: ValidatedSetupFlags;
  readonly flags: SetupFlags;
  readonly streams?: LoginUiStreams;
  readonly signal: AbortSignal;
}): Promise<SetupResult["provider"]> {
  const { providerId, apiKey } = options.parsed;
  if (providerId === undefined) return undefined;

  if (apiKey !== undefined) {
    await options.client.setProviderApiKey(providerId, { key: apiKey }, options.signal);
    return { id: providerId, authMethod: "api_key" };
  }
  if (options.flags.oauth) {
    const completed = await runProviderLogin({
      client: options.client,
      providerId,
      oauth: true,
      json: options.flags.json,
      signal: options.signal,
      streams: options.streams,
    });
    if (completed === undefined) {
      throw new Error("OAuth login cancelled");
    }
    return { id: providerId, authMethod: "oauth" };
  }

  const { providers } = await options.client.listProviders(options.signal);
  const found = providers.find((provider) => provider.id === providerId);
  if (found === undefined) {
    throw new Error(`Unknown provider "${providerId}"`);
  }
  if (!found.configured) {
    throw new Error(
      `Provider "${providerId}" is not configured; pass --api-key, --api-key-env, or --oauth.`,
    );
  }
  return { id: providerId, authMethod: "existing" };
}

async function promptModelChoices(options: {
  readonly client: EeveeClient;
  readonly initialSettings: EngineSettings;
  readonly prompt: PromptReader;
  readonly signal: AbortSignal;
}): Promise<{ readonly routerModel?: ModelChoice; readonly workerModel?: ModelChoice }> {
  const { models } = await options.client.listModels({ available: true, signal: options.signal });
  const suggestedDefault =
    options.initialSettings.models?.router !== undefined
      ? `${options.initialSettings.models.router.provider}/${options.initialSettings.models.router.modelId}`
      : models[0] !== undefined
        ? `${models[0].provider}/${models[0].id}`
        : "";

  const routerHint = suggestedDefault ? ` [${suggestedDefault}]` : "";
  const routerRaw = (
    await options.prompt.question(
      `Default Router model (<provider/modelId>)${routerHint}: `,
      options.signal,
    )
  ).trim();
  const routerSpec = routerRaw.length > 0 ? routerRaw : suggestedDefault;
  const routerModel =
    routerSpec.length > 0 ? parseModelFlag(routerSpec, "--router-model") : undefined;

  const workerDefault =
    options.initialSettings.models?.worker !== undefined
      ? `${options.initialSettings.models.worker.provider}/${options.initialSettings.models.worker.modelId}`
      : routerSpec;
  const workerHint = workerDefault ? ` [${workerDefault}]` : "";
  const workerRaw = (
    await options.prompt.question(
      `Default Worker model (<provider/modelId>)${workerHint}: `,
      options.signal,
    )
  ).trim();
  const workerSpec = workerRaw.length > 0 ? workerRaw : workerDefault;
  const workerModel =
    workerSpec.length > 0 ? parseModelFlag(workerSpec, "--worker-model") : undefined;

  return {
    ...(routerModel === undefined ? {} : { routerModel }),
    ...(workerModel === undefined ? {} : { workerModel }),
  };
}

async function promptWorkspaceTarget(options: {
  readonly existingProjectCount: number;
  readonly cwd: string;
  readonly prompt: PromptReader;
  readonly signal: AbortSignal;
}): Promise<{ readonly workspace?: string; readonly title?: string }> {
  const workspacePrompt =
    options.existingProjectCount === 0
      ? `Initial project workspace directory [${options.cwd}]: `
      : "Create an initial project workspace directory (press Enter to skip): ";
  const workspaceRaw = (await options.prompt.question(workspacePrompt, options.signal)).trim();
  const workspaceTarget =
    workspaceRaw.length > 0
      ? workspaceRaw
      : options.existingProjectCount === 0
        ? options.cwd
        : undefined;
  if (workspaceTarget === undefined) return {};

  const titleRaw = (
    await options.prompt.question("Project title (optional): ", options.signal)
  ).trim();
  return {
    workspace: resolve(workspaceTarget),
    ...(titleRaw.length > 0 ? { title: titleRaw } : {}),
  };
}

export async function runSetup(options: {
  readonly client: EeveeClient;
  readonly flags: SetupFlags;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly streams?: LoginUiStreams;
  readonly cwd?: string;
}): Promise<SetupResult> {
  const parsed = validateSetupFlags(options.flags, options.env);
  const hasExplicitFlags =
    parsed.providerId !== undefined ||
    parsed.apiKey !== undefined ||
    options.flags.oauth === true ||
    parsed.routerModel !== undefined ||
    parsed.workerModel !== undefined ||
    parsed.workspace !== undefined ||
    parsed.title !== undefined;

  const stdin = options.streams?.stdin ?? process.stdin;
  const stdout = options.streams?.stdout ?? process.stdout;
  const isTTY = options.streams?.isTTY ?? (stdin as { isTTY?: boolean }).isTTY === true;
  const interactive = !hasExplicitFlags && isTTY && !options.flags.json;
  const prompt = interactive ? createPromptReader(stdin, stdout, isTTY) : undefined;

  try {
    let provider: SetupResult["provider"];
    let initialSettings: EngineSettings | undefined;
    let existingProjectCount = 0;

    if (prompt !== undefined) {
      const [{ providers }, loadedSettings, { projects }] = await Promise.all([
        options.client.listProviders(options.signal),
        options.client.getSettings(options.signal),
        options.client.listProjects(options.signal),
      ]);
      initialSettings = loadedSettings;
      existingProjectCount = projects.length;
      provider = await authenticateInteractiveProvider({
        client: options.client,
        providers,
        prompt,
        stdout,
        streams: options.streams,
        signal: options.signal,
      });
    } else {
      provider = await authenticateFlaggedProvider({
        client: options.client,
        parsed,
        flags: options.flags,
        streams: options.streams,
        signal: options.signal,
      });
    }

    const modelChoices =
      prompt !== undefined && initialSettings !== undefined
        ? await promptModelChoices({
            client: options.client,
            initialSettings,
            prompt,
            signal: options.signal,
          })
        : {
            ...(parsed.routerModel === undefined ? {} : { routerModel: parsed.routerModel }),
            ...(parsed.workerModel === undefined ? {} : { workerModel: parsed.workerModel }),
          };

    const settings =
      modelChoices.routerModel !== undefined || modelChoices.workerModel !== undefined
        ? await options.client.patchSettings(
            {
              models: {
                ...(modelChoices.routerModel === undefined
                  ? {}
                  : { router: modelChoices.routerModel }),
                ...(modelChoices.workerModel === undefined
                  ? {}
                  : { worker: modelChoices.workerModel }),
              },
            },
            options.signal,
          )
        : (initialSettings ?? (await options.client.getSettings(options.signal)));

    const projectTarget =
      prompt !== undefined
        ? await promptWorkspaceTarget({
            existingProjectCount,
            cwd: options.cwd ?? process.cwd(),
            prompt,
            signal: options.signal,
          })
        : {
            ...(parsed.workspace === undefined ? {} : { workspace: parsed.workspace }),
            ...(parsed.title === undefined ? {} : { title: parsed.title }),
          };

    let project: ProjectSummary | undefined;
    if (projectTarget.workspace !== undefined) {
      const created = await options.client.createProject(
        {
          workspaces: [projectTarget.workspace],
          ...(projectTarget.title === undefined ? {} : { title: projectTarget.title }),
        },
        options.signal,
      );
      project = created.project;
    }

    const readiness = await options.client.ready(options.signal);
    return {
      ...(provider === undefined ? {} : { provider }),
      settings,
      ...(project === undefined ? {} : { project }),
      readiness,
    };
  } finally {
    prompt?.close();
  }
}

export function registerSetupCommands(program: Command, env: NodeJS.ProcessEnv): void {
  program
    .command("setup")
    .description("Guide initial Eevee setup: provider credentials, default models, and workspace")
    .option("--provider <providerId>", "Provider ID to authenticate")
    .option("--api-key <key>", "API key for --provider")
    .option("--api-key-env <envVar>", "Environment variable holding the API key for --provider")
    .option("--oauth", "Authenticate --provider via interactive OAuth")
    .option("--router-model <provider/modelId>", "Default Router model")
    .option("--worker-model <provider/modelId>", "Default Worker model")
    .option("--workspace <dir>", "Workspace directory for an initial project")
    .option("--title <title>", "Title for the initial project")
    .option("--json", "Output JSON")
    .action(async (options: SetupFlags) => {
      validateSetupFlags(options, env);
      const { client } = await connectLocalEngine(env);
      const result = await withSignalAbort((signal) =>
        runSetup({ client, flags: options, env, signal }),
      );
      if (result === undefined) return;
      printResult(result, options, formatSetupResult);
      if (!result.readiness.ready) {
        throw new CliExitError(EXIT_ERROR, "", { printed: true });
      }
    });
}
