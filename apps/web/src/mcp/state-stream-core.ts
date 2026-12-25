import type { McpStateResponse } from "@eevee/protocol";

export function selectMcpState(
  queried: McpStateResponse | undefined,
  pushed: McpStateResponse | undefined,
): McpStateResponse | undefined {
  return pushed ?? queried;
}
