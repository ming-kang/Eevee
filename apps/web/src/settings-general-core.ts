import {
  type ConfigBundle,
  type HealthResponse,
  type McpStateResponse,
  REDACTED_SECRET,
  type SystemDiagnosticsResponse,
} from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";

export type Diagnostics = {
  readonly system: SystemDiagnosticsResponse;
  readonly health: HealthResponse;
  readonly mcp: McpStateResponse;
};

export function configImportSummary({
  modelProfiles,
  mcpServers,
  modelsConfig,
  ...bundle
}: ConfigBundle): { parts: { label: LocaleKey; names: string[] }[]; keysLeftOut: boolean } {
  return {
    parts: (
      [
        ["Providers", modelsConfig && Object.keys(modelsConfig.providers ?? {})],
        ["Worker profiles", modelProfiles.profiles.map(({ id }) => id)],
        ["MCP servers", Object.keys(mcpServers)],
        ["Skills", bundle.skillsPolicy && Object.keys(bundle.skillsPolicy)],
      ] as const
    ).flatMap(([label, names]) => (names ? [{ label, names }] : [])),
    keysLeftOut: JSON.stringify({ mcpServers, modelsConfig, ...bundle }).includes(REDACTED_SECRET),
  };
}

export function diagnosticsReport({ system, health, mcp }: Diagnostics, browser: string): string {
  const projects = system.projects.map(({ id, title: _, configStatus, ...rest }) =>
    [id, ...Object.entries(rest).map(([key, value]) => `${key}=${value}`)].join(" "),
  );
  const servers = mcp.status.map(({ name, status, error }) =>
    [name, status, error].filter(Boolean).join(" · "),
  );
  return [
    `Eevee ${health.engineVersion} (protocol ${health.protocolVersion})`,
    `Browser: ${browser}`,
    `Uptime: ${Math.floor(system.uptimeMs / 60_000)} min`,
    `Data directory: ${system.dataDir}`,
    ...["Projects", "MCP servers", "Recent log"].flatMap((title, index) => {
      const lines = [projects, servers, system.recentLogs][index] ?? [];
      return ["", `${title}:`, ...(lines.length ? lines : ["(none)"])];
    }),
  ].join("\n");
}
