import { validateWithSchema } from "./schemas/common.ts";
import { type McpExposure, McpExposureSchema } from "./schemas/mcp.ts";

export const DEFAULT_MCP_EXPOSURE: McpExposure = "direct";

export function isMcpServerName(name: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(name);
}

export function parseMcpExposure(value: unknown): McpExposure | undefined {
  const parsed = validateWithSchema(McpExposureSchema, value);
  return parsed.ok ? parsed.value : undefined;
}

export function isMcpOverrideEntry(config: Readonly<Record<string, unknown>> | undefined): boolean {
  if (config === undefined) return false;
  return config.command === undefined && config.url === undefined && config.type === undefined;
}
