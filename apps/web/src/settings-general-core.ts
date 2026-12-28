import {
  type ConfigBundle,
  configuredWorkerProfiles,
  type HealthResponse,
  type McpServerEntryInput,
  type McpStateResponse,
  type ModelChoice,
  type ProviderSummary,
  REDACTED_SECRET,
  type SystemDiagnosticsResponse,
  type WorkerModelsPatch,
  type WorkerProfile,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";

export type Diagnostics = {
  readonly system: SystemDiagnosticsResponse;
  readonly health: HealthResponse;
  readonly mcp: McpStateResponse;
};

export function excludedProviderAccounts(
  providers: readonly Pick<ProviderSummary, "id" | "authSource">[],
) {
  return providers.filter((item) => item.authSource === "auth.json").map((item) => item.id);
}

export function removedMcpOverrides(
  project: Record<string, McpServerEntryInput>,
  incoming: ConfigBundle["mcpServers"],
) {
  return Object.entries(project).flatMap(([name, entry]) =>
    !Object.hasOwn(incoming, name) && !("command" in entry || "url" in entry || "type" in entry)
      ? [name]
      : [],
  );
}

function modelNames(bundle: ConfigBundle) {
  return Object.entries(bundle.modelsConfig?.providers ?? {}).flatMap(([id, provider]) =>
    [
      ...(provider.models ?? []).map((model) => model.id),
      ...Object.keys(provider.modelOverrides ?? {}),
    ].map((model) => `${id}/${model}`),
  );
}

export function configImportSummary(
  bundle: ConfigBundle,
  current: ConfigBundle,
  configured: readonly string[],
) {
  const { settings, mcpServers, modelsConfig } = bundle;
  const parts: { label: LocaleKey; names: string[] }[] = [];
  const providers = Object.keys(modelsConfig?.providers ?? {});
  const accounts = new Set(providers);
  const incoming = new Set(modelNames(bundle));
  if (modelsConfig) {
    parts.push({ label: "Providers", names: providers });
    if (incoming.size) parts.push({ label: "Models", names: [...incoming] });
  }
  const roles: { id: string; model: ModelChoice }[] = configuredWorkerProfiles(
    settings.models?.workers,
  );
  if (settings.models?.router) roles.unshift({ id: "Router", model: settings.models.router });
  for (const { model } of roles) accounts.add(model.provider);
  parts.push(
    {
      label: "Model assignments",
      names: roles.map(({ id, model }) => `${id} → ${model.provider}/${model.modelId}`),
    },
    { label: "MCP servers", names: Object.keys(mcpServers) },
    { label: "Skill policies", names: Object.keys(bundle.skillsPolicy ?? {}) },
  );
  if (modelsConfig) {
    const removed = Object.keys(current.modelsConfig?.providers ?? {}).filter(
      (id) => !providers.includes(id),
    );
    if (removed.length) parts.push({ label: "Provider configs removed", names: removed });
    const missing = modelNames(current).filter((name) => !incoming.has(name));
    if (missing.length) parts.push({ label: "Model configs removed", names: missing });
  }
  const removedServers = Object.keys(current.mcpServers).filter(
    (name) => !Object.hasOwn(mcpServers, name),
  );
  if (removedServers.length) parts.push({ label: "MCP servers removed", names: removedServers });
  return {
    parts,
    removedServers,
    checkAuth: [...accounts].filter((id) => !configured.includes(id)),
    hasRedactions: JSON.stringify(bundle).includes(REDACTED_SECRET),
  };
}

export function workerModelPatch(id: WorkerProfile, model: ModelChoice | null): WorkerModelsPatch {
  return { [id]: model };
}

export function diagnosticsReport({ system, health, mcp }: Diagnostics, browser: string): string {
  const projects = system.projects.map(({ id, title: _, configStatus, ...rest }) =>
    [id, ...Object.entries(rest).map(([key, value]) => `${key}=${value}`)].join(" "),
  );
  const servers = mcp.status.map(({ name, status, error }) =>
    [name, status, error].filter(Boolean).join(" · "),
  );
  return [
    `Eevee ${health.engineVersion}`,
    `Browser: ${browser}`,
    `Uptime: ${Math.floor(system.uptimeMs / 60_000)} min`,
    `Data directory: ${system.dataDir}`,
    ...["Projects", "MCP servers", "Recent log"].flatMap((title, index) => {
      const lines = [projects, servers, system.recentLogs][index] ?? [];
      return ["", `${title}:`, ...(lines.length ? lines : ["(none)"])];
    }),
  ].join("\n");
}
