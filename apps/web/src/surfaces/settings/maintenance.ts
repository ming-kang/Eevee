import type {
  ConfigBundle,
  McpServerEntryInput,
  NetworkProxy,
  SystemDiagnosticsResponse,
} from "@eevee/protocol";
import { deepEqualJson, isValidProxyUrl, REDACTED_SECRET } from "@eevee/protocol";
import { bindings } from "./models.ts";

export type ProxyDraft = NetworkProxy & { enabled: boolean };

export function proxyDraft(saved?: NetworkProxy, paused?: NetworkProxy): ProxyDraft {
  return { ...(saved ?? paused ?? { url: "" }), enabled: !!saved };
}

export function proxyValue(input: ProxyDraft): NetworkProxy | null | undefined {
  if (!input.enabled) return null;
  const value = input.url.trim();
  const url = value.includes("://") ? value : `http://${value}`;
  if (!isValidProxyUrl(url)) return undefined;
  const noProxy = input.noProxy
    ?.split(/[\s,]+/)
    .filter(Boolean)
    .join(",");
  return noProxy ? { url, noProxy } : { url };
}

export function proxyChange(base: ProxyDraft, draft: ProxyDraft, current?: NetworkProxy) {
  const proxy = proxyValue(draft);
  if (proxy === undefined) return { invalid: true };
  if (deepEqualJson(proxy, current ?? null)) return { patch: null };
  const { enabled, ...saved } = base;
  if (!deepEqualJson(enabled ? saved : null, current ?? null)) return { conflict: true };
  return { patch: { proxy } };
}

function modelNames(bundle: ConfigBundle) {
  return Object.entries(bundle.modelsConfig?.providers ?? {}).flatMap(([id, value]) =>
    [
      ...(value.models?.map((model) => model.id) ?? []),
      ...Object.keys(value.modelOverrides ?? {}),
    ].map((name) => `${id}/${name}`),
  );
}

export function backupChanges(next: ConfigBundle, before: ConfigBundle, configured: string[]) {
  const providers = Object.keys(next.modelsConfig?.providers ?? {});
  const models = modelNames(next);
  const used = new Set(providers);
  const roles = Object.entries(bindings(next.settings)).flatMap(([role, model]) => {
    if (!model) return [];
    used.add(model.provider);
    return [`${role} → ${model.provider}/${model.modelId}`];
  });
  const servers = Object.keys(next.mcpServers);
  const skills = Object.keys(next.skillsPolicy ?? {});
  return {
    providers,
    models,
    roles,
    servers,
    skills,
    missing: Array.from(used).filter((id) => !configured.includes(id)),
    removedProviders: next.modelsConfig
      ? Object.keys(before.modelsConfig?.providers ?? {}).filter((id) => !providers.includes(id))
      : [],
    removedModels: next.modelsConfig ? modelNames(before).filter((id) => !models.includes(id)) : [],
    removedServers: Object.keys(before.mcpServers).filter((id) => !servers.includes(id)),
    removedSkills: Object.keys(before.skillsPolicy ?? {}).filter((name) => !skills.includes(name)),
    masked: JSON.stringify(next).includes(REDACTED_SECRET),
  };
}

export function removedOverrides(
  projectServers: Record<string, McpServerEntryInput>,
  removed: string[],
) {
  return Object.entries(projectServers).flatMap(([name, entry]) =>
    removed.includes(name) && !("url" in entry || "command" in entry || "type" in entry)
      ? [name]
      : [],
  );
}

export function diagnosticsSummary(
  version: string,
  data: SystemDiagnosticsResponse,
  connected: number,
  servers: number,
) {
  const projects = data.projects.filter((project) => project.state === "active");
  const pending = projects.filter(
    ({ configStatus: status }) => status && status.desiredGeneration !== status.appliedGeneration,
  );
  return [
    `Eevee ${version}`,
    `Uptime: ${Math.floor(data.uptimeMs / 60000)} min`,
    `Active projects: ${projects.length}`,
    `Pending settings: ${pending.length}`,
    `Failed settings: ${pending.filter((project) => project.configStatus?.failed).length}`,
    `MCP: ${connected}/${servers}`,
  ].join("\n");
}
