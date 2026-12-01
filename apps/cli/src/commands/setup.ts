import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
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

type InteractivePrompt = {
  question(query: string, signal: AbortSignal): Promise<string>;
  secret(query: string, signal: AbortSignal): Promise<string>;
  close(): void;
};

function createInteractivePrompt(
  stdin: NodeJS.ReadableStream,
  stdout: NodeJS.WritableStream,
  isTTY: boolean,
): InteractivePrompt {
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (muted) callback();
      else stdout.write(chunk, encoding, () => callback());
    },
  });
  const rl = createInterface({ input: stdin, output, terminal: isTTY });
  return {
    question: (query, signal) => rl.question(query, { signal }),
    async secret(query, signal) {
      stdout.write(query);
      muted = true;
      try {
        return await rl.question("", { signal });
      } finally {
        muted = false;
        stdout.write("\n");
      }
    },
    close: () => rl.close(),
  };
}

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

function validateSetupFlags(
  options: SetupFlags,
  env: NodeJS.ProcessEnv,
): {
  readonly providerId?: string;
  readonly apiKey?: string;
  readonly routerModel?: ModelChoice;
  readonly workerModel?: ModelChoice;
  readonly workspace?: string;
  readonly title?: string;
} {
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

async function runInteractiveSetup(options: {
  readonly client: EeveeClient;
  readonly signal: AbortSignal;
  readonly streams?: LoginUiStreams;
  readonly cwd: string;
}): Promise<SetupResult> {
  const stdin = options.streams?.stdin ?? process.stdin;
  const stdout = options.streams?.stdout ?? process.stdout;
  const isTTY = options.streams?.isTTY ?? (stdin as { isTTY?: boolean }).isTTY === true;
  const prompt = createInteractivePrompt(stdin, stdout, isTTY);

  try {
    const [{ providers }, initialSettings, { projects }] = await Promise.all([
      options.client.listProviders(options.signal),
      options.client.getSettings(options.signal),
      options.client.listProjects(options.signal),
    ]);

    let configuredProvider: SetupResult["provider"];
    const alreadyConfigured = providers.filter((provider) => provider.configured);
    stdout.write("Eevee initial setup\n");
    if (alreadyConfigured.length > 0) {
      stdout.write(
        `Configured providers: ${alreadyConfigured.map((provider) => provider.id).join(", ")}\n`,
      );
    } else {
      stdout.write("No providers are configured yet.\n");
    }

    const providerPrompt =
      alreadyConfigured.length > 0
        ? "Provider ID to authenticate (press Enter to skip): "
        : "Provider ID to authenticate (e.g. anthropic, openai): ";
    const chosenProviderId = (await prompt.question(providerPrompt, options.signal)).trim();
    if (chosenProviderId.length > 0) {
      const found: ProviderSummary | undefined = providers.find(
        (provider) => provider.id === chosenProviderId,
      );
      if (found === undefined) {
        throw new Error(`Unknown provider "${chosenProviderId}"`);
      }

      let useOAuth = false;
      if (found.authMethods.oauth && found.authMethods.apiKey) {
        stdout.write(`Authentication method for ${found.name}:\n  1) API key\n  2) OAuth\n`);
        const choice = (await prompt.question("Select [1/2]: ", options.signal)).trim();
        useOAuth = choice === "2" || choice.toLowerCase() === "oauth";
      } else if (found.authMethods.oauth && !found.authMethods.apiKey) {
        useOAuth = true;
      }

      if (useOAuth) {
        prompt.close();
        const completed = await runProviderLogin({
          client: options.client,
          providerId: found.id,
          oauth: true,
          signal: options.signal,
          streams: options.streams,
        });
        if (completed === undefined) {
          throw new Error("OAuth login cancelled");
        }
        configuredProvider = { id: found.id, authMethod: "oauth" };
        // Reopen prompt for remaining steps after login-ui closes its readline.
        return runInteractivePostAuthSteps({
          client: options.client,
          signal: options.signal,
          streams: options.streams,
          cwd: options.cwd,
          initialSettings,
          existingProjectCount: projects.length,
          configuredProvider,
        });
      }

      const secret = (
        await prompt.secret(`Enter API key for ${found.name}: `, options.signal)
      ).trim();
      if (secret.length === 0) {
        throw new Error("API key must not be empty");
      }
      await options.client.setProviderApiKey(found.id, { key: secret }, options.signal);
      configuredProvider = { id: found.id, authMethod: "api_key" };
    }

    return await finishInteractiveSteps({
      client: options.client,
      signal: options.signal,
      prompt,
      stdout,
      cwd: options.cwd,
      initialSettings,
      existingProjectCount: projects.length,
      configuredProvider,
    });
  } finally {
    prompt.close();
  }
}

async function runInteractivePostAuthSteps(options: {
  readonly client: EeveeClient;
  readonly signal: AbortSignal;
  readonly streams?: LoginUiStreams;
  readonly cwd: string;
  readonly initialSettings: EngineSettings;
  readonly existingProjectCount: number;
  readonly configuredProvider: SetupResult["provider"];
}): Promise<SetupResult> {
  const stdin = options.streams?.stdin ?? process.stdin;
  const stdout = options.streams?.stdout ?? process.stdout;
  const isTTY = options.streams?.isTTY ?? (stdin as { isTTY?: boolean }).isTTY === true;
  const prompt = createInteractivePrompt(stdin, stdout, isTTY);
  try {
    return await finishInteractiveSteps({
      client: options.client,
      signal: options.signal,
      prompt,
      stdout,
      cwd: options.cwd,
      initialSettings: options.initialSettings,
      existingProjectCount: options.existingProjectCount,
      configuredProvider: options.configuredProvider,
    });
  } finally {
    prompt.close();
  }
}

async function finishInteractiveSteps(options: {
  readonly client: EeveeClient;
  readonly signal: AbortSignal;
  readonly prompt: InteractivePrompt;
  readonly stdout: NodeJS.WritableStream;
  readonly cwd: string;
  readonly initialSettings: EngineSettings;
  readonly existingProjectCount: number;
  readonly configuredProvider: SetupResult["provider"];
}): Promise<SetupResult> {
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
  const routerChoice =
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
  const workerChoice =
    workerSpec.length > 0 ? parseModelFlag(workerSpec, "--worker-model") : undefined;

  let settings = options.initialSettings;
  if (routerChoice !== undefined || workerChoice !== undefined) {
    settings = await options.client.patchSettings(
      {
        models: {
          ...(routerChoice === undefined ? {} : { router: routerChoice }),
          ...(workerChoice === undefined ? {} : { worker: workerChoice }),
        },
      },
      options.signal,
    );
  }

  let project: ProjectSummary | undefined;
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
  if (workspaceTarget !== undefined) {
    const titleRaw = (
      await options.prompt.question("Project title (optional): ", options.signal)
    ).trim();
    const created = await options.client.createProject(
      {
        workspaces: [resolve(workspaceTarget)],
        ...(titleRaw.length > 0 ? { title: titleRaw } : {}),
      },
      options.signal,
    );
    project = created.project;
  }

  const readiness = await options.client.ready(options.signal);
  return {
    ...(options.configuredProvider === undefined ? {} : { provider: options.configuredProvider }),
    settings,
    ...(project === undefined ? {} : { project }),
    readiness,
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
  const isTTY = options.streams?.isTTY ?? (stdin as { isTTY?: boolean }).isTTY === true;

  if (!hasExplicitFlags && isTTY && !options.flags.json) {
    return runInteractiveSetup({
      client: options.client,
      signal: options.signal,
      streams: options.streams,
      cwd: options.cwd ?? process.cwd(),
    });
  }

  let providerResult: SetupResult["provider"];
  if (parsed.providerId !== undefined) {
    if (parsed.apiKey !== undefined) {
      await options.client.setProviderApiKey(
        parsed.providerId,
        { key: parsed.apiKey },
        options.signal,
      );
      providerResult = { id: parsed.providerId, authMethod: "api_key" };
    } else if (options.flags.oauth) {
      const completed = await runProviderLogin({
        client: options.client,
        providerId: parsed.providerId,
        oauth: true,
        json: options.flags.json,
        signal: options.signal,
        streams: options.streams,
      });
      if (completed === undefined) {
        throw new Error("OAuth login cancelled");
      }
      providerResult = { id: parsed.providerId, authMethod: "oauth" };
    } else {
      const { providers } = await options.client.listProviders(options.signal);
      const found = providers.find((provider) => provider.id === parsed.providerId);
      if (found === undefined) {
        throw new Error(`Unknown provider "${parsed.providerId}"`);
      }
      if (!found.configured) {
        throw new Error(
          `Provider "${parsed.providerId}" is not configured; pass --api-key, --api-key-env, or --oauth.`,
        );
      }
      providerResult = { id: parsed.providerId, authMethod: "existing" };
    }
  }

  let settings: EngineSettings;
  if (parsed.routerModel !== undefined || parsed.workerModel !== undefined) {
    settings = await options.client.patchSettings(
      {
        models: {
          ...(parsed.routerModel === undefined ? {} : { router: parsed.routerModel }),
          ...(parsed.workerModel === undefined ? {} : { worker: parsed.workerModel }),
        },
      },
      options.signal,
    );
  } else {
    settings = await options.client.getSettings(options.signal);
  }

  let project: ProjectSummary | undefined;
  if (parsed.workspace !== undefined) {
    const created = await options.client.createProject(
      {
        workspaces: [parsed.workspace],
        ...(parsed.title === undefined ? {} : { title: parsed.title }),
      },
      options.signal,
    );
    project = created.project;
  }

  const readiness = await options.client.ready(options.signal);
  return {
    ...(providerResult === undefined ? {} : { provider: providerResult }),
    settings,
    ...(project === undefined ? {} : { project }),
    readiness,
  };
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
