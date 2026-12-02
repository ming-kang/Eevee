import {
  isMcpOverrideEntry,
  type McpServerConfigPayload,
  type McpServerEntryInput,
  type McpServerOverridePayload,
  type McpServerRolesInput,
  type McpServerSnapshotPayload,
  type McpStateResponse,
  mcpConnectionFieldsMatch,
  normalizeMcpExposure,
  type ProjectMcpStateResponse,
} from "@eevee/protocol";
import { buildConfigFromForm, getExplicitToolExposure, type ServerFormState } from "./codec.ts";

export type NormalizedMcpState = {
  readonly statuses: readonly McpServerSnapshotPayload[];
  readonly globalServers: Readonly<Record<string, McpServerConfigPayload>>;
  readonly projectServers: Readonly<Record<string, McpServerEntryInput>>;
  readonly effectiveServers: Readonly<Record<string, McpServerConfigPayload>>;
};

export type ToolExposureUpdateResult =
  | { readonly action: "upsert"; readonly config: McpServerEntryInput }
  | { readonly action: "delete" }
  | { readonly action: "noop" };

export function buildRoleTogglePatch(
  srv: McpServerSnapshotPayload,
  role: "router" | "worker",
  checked: boolean,
  isProjectOverride: boolean,
): { readonly roles: McpServerRolesInput } {
  if (isProjectOverride) {
    return { roles: { [role]: checked } };
  }
  const currentRouter = srv.roles?.router !== false;
  const currentWorker = srv.roles?.worker !== false;
  return {
    roles: {
      router: role === "router" ? checked : currentRouter,
      worker: role === "worker" ? checked : currentWorker,
    },
  };
}

export function mergeProjectOverridePatch(
  existingOverride: McpServerEntryInput | undefined,
  patch: McpServerOverridePayload,
): McpServerEntryInput {
  const base: McpServerEntryInput = existingOverride ?? {};
  if (base.roles && patch.roles) {
    return {
      ...base,
      ...patch,
      roles: { ...base.roles, ...patch.roles },
    };
  }
  return { ...base, ...patch };
}

export function normalizeMcpState(
  res: McpStateResponse | ProjectMcpStateResponse | undefined,
): NormalizedMcpState {
  if (!res) {
    return {
      statuses: [],
      globalServers: {},
      projectServers: {},
      effectiveServers: {},
    };
  }
  if ("servers" in res) {
    return {
      statuses: res.status,
      globalServers: res.servers,
      projectServers: {},
      effectiveServers: res.servers,
    };
  }
  return {
    statuses: res.status,
    globalServers: res.globalServers,
    projectServers: res.projectServers,
    effectiveServers: res.effectiveServers,
  };
}

export function buildScopedServerPayload(opts: {
  readonly isProject: boolean;
  readonly serverName: string;
  readonly form: ServerFormState;
  readonly globalServers: Readonly<Record<string, McpServerConfigPayload>>;
  readonly projectServers: Readonly<Record<string, McpServerEntryInput>>;
  readonly effectiveServers: Readonly<Record<string, McpServerConfigPayload>>;
}): McpServerEntryInput {
  const { isProject, serverName, form, globalServers, projectServers, effectiveServers } = opts;
  const existingConfig =
    form.mode === "edit" ? (effectiveServers[serverName] ?? globalServers[serverName]) : undefined;
  const fullConfig = buildConfigFromForm(form, existingConfig);

  if (isProject && form.mode === "edit" && Object.hasOwn(globalServers, serverName)) {
    const globalEntry = globalServers[serverName];
    const existingProject = projectServers[serverName];
    if (
      globalEntry &&
      (existingProject === undefined || isMcpOverrideEntry(existingProject)) &&
      mcpConnectionFieldsMatch(fullConfig, globalEntry) &&
      (globalEntry.timeout === undefined || fullConfig.timeout !== undefined)
    ) {
      const overrideToolExposure = getExplicitToolExposure(existingProject);
      const descriptionChanged = fullConfig.description !== globalEntry.description;
      const timeoutChanged =
        fullConfig.timeout !== undefined && fullConfig.timeout !== globalEntry.timeout;
      const override: McpServerOverridePayload = {
        enabled: form.enabled,
        exposure: form.exposure,
        roles: {
          router: form.roleRouter,
          worker: form.roleWorker,
        },
        ...(descriptionChanged ? { description: fullConfig.description ?? "" } : {}),
        ...(timeoutChanged ? { timeout: fullConfig.timeout } : {}),
        ...(Object.keys(overrideToolExposure).length > 0
          ? { toolExposure: overrideToolExposure }
          : {}),
      };
      return override;
    }
  }

  return fullConfig;
}

export function buildPatchedServerConfig(opts: {
  readonly isProject: boolean;
  readonly server: McpServerSnapshotPayload;
  readonly globalServers: Readonly<Record<string, McpServerConfigPayload>>;
  readonly projectServers: Readonly<Record<string, McpServerEntryInput>>;
  readonly effectiveServers: Readonly<Record<string, McpServerConfigPayload>>;
  readonly patch: McpServerOverridePayload;
}): McpServerEntryInput {
  const { isProject, server, globalServers, projectServers, effectiveServers, patch } = opts;
  if (!isProject) {
    const base = globalServers[server.name];
    return base ? { ...base, ...patch } : { ...patch };
  }
  if (server.scope === "project") {
    const base = projectServers[server.name] ?? effectiveServers[server.name];
    return base ? { ...base, ...patch } : { ...patch };
  }
  return mergeProjectOverridePatch(projectServers[server.name], patch);
}

export function resolveToolExposureUpdate(opts: {
  readonly isProject: boolean;
  readonly server: McpServerSnapshotPayload;
  readonly globalServers: Readonly<Record<string, McpServerConfigPayload>>;
  readonly projectServers: Readonly<Record<string, McpServerEntryInput>>;
  readonly toolName: string;
  readonly nextValue: string;
}): ToolExposureUpdateResult {
  const { isProject, server, globalServers, projectServers, toolName, nextValue } = opts;
  const base: McpServerEntryInput = isProject
    ? (projectServers[server.name] ?? {})
    : (globalServers[server.name] ?? {});
  const currentMap = { ...getExplicitToolExposure(base) };
  if (nextValue === "") {
    delete currentMap[toolName];
  } else {
    currentMap[toolName] = normalizeMcpExposure(nextValue);
  }

  const nextConfig: McpServerEntryInput = { ...base };
  if (Object.keys(currentMap).length > 0) {
    nextConfig.toolExposure = currentMap;
  } else {
    delete nextConfig.toolExposure;
  }

  if (
    isProject &&
    server.scope !== "project" &&
    isMcpOverrideEntry(nextConfig) &&
    Object.keys(nextConfig).length === 0
  ) {
    return Object.hasOwn(projectServers, server.name) ? { action: "delete" } : { action: "noop" };
  }

  return { action: "upsert", config: nextConfig };
}
