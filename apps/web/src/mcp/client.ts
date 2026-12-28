import type { McpExposure, McpServerSnapshot } from "@eevee/protocol";
import { api } from "../api.ts";
import type { LocaleKey } from "../i18n-core.ts";

export const globalMcp = api.mcp(undefined);

export const MCP_STATUS_LABELS = {
  idle: "Not connected",
  connecting: "Connecting…",
  connected: "Connected",
  auth_required: "Sign in to use this server",
  degraded: "Degraded",
  disconnected: "Disconnected",
  failed: "Failed",
  disabled: "Disabled",
  closed: "Closed",
} as const satisfies Record<McpServerSnapshot["status"], LocaleKey>;

export const needsAttention = (status: McpServerSnapshot["status"]) =>
  status === "auth_required" ||
  status === "degraded" ||
  status === "disconnected" ||
  status === "failed";

export const MCP_EXPOSURE_LABELS = {
  direct: "Always",
  deferred: "On demand",
  hidden: "Hidden",
} as const satisfies Record<McpExposure, LocaleKey>;
