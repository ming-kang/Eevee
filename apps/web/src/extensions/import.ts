import type { McpServerConfigPayload, McpStateResponse } from "@eevee/protocol";
import { errorDetail } from "../lib/errors.ts";
import { validateConfig, validateName } from "./connection.ts";
import type { Labels } from "./labels.ts";
import { serverNames } from "./policies.ts";

const keys = new Set([
  "type",
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "oauth",
  "description",
  "enabled",
  "timeout",
  "protocol",
  "exposure",
  "toolExposure",
  "roles",
]);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readServers(text: string, t: Labels) {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new Error(t.invalidJSON);
  }
  const entries = record(root) ? (root.mcpServers ?? root.servers ?? root) : undefined;
  if (!record(entries) || !Object.keys(entries).length) throw new Error(t.emptyJSON);
  return { root, entries };
}

export function updateServerChoice(text: string, name: string, enabled: boolean, t: Labels) {
  const { root, entries } = readServers(text, t);
  const raw = entries[name];
  if (!record(raw)) throw new Error(t.invalidConfig);
  delete raw.disabled;
  raw.enabled = enabled;
  return JSON.stringify(root, null, 2);
}

export function parseServers(text: string, taken: string[], t: Labels) {
  const { entries } = readServers(text, t);
  return Object.entries(entries).map(([name, raw]) => {
    validateName(name, taken, t);
    if (!record(raw)) throw new Error(`${name} · ${t.invalidConfig}`);
    const config = Object.fromEntries(Object.entries(raw).filter(([key]) => keys.has(key)));
    if (typeof raw.serverUrl === "string" && config.url === undefined) config.url = raw.serverUrl;
    if (raw.disabled === true) config.enabled = false;
    try {
      return [name, validateConfig(config, t)] as const;
    } catch (error) {
      throw new Error(`${name} · ${errorDetail(error)}`);
    }
  });
}

export type ServerEntry = readonly [string, McpServerConfigPayload];

export async function importServers(
  servers: ServerEntry[],
  state: McpStateResponse,
  save: (name: string, config: McpServerConfigPayload) => Promise<McpStateResponse>,
  t: Labels,
) {
  const taken = serverNames(state);
  for (const [name] of servers) validateName(name, taken, t);
  const added: string[] = [];
  let current = state;
  for (const [name, config] of servers) {
    try {
      validateName(name, serverNames(current), t);
      current = await save(name, config);
      added.push(name);
    } catch (error) {
      if (!added.length) throw error;
      const remaining = Object.fromEntries(servers.slice(added.length));
      return {
        text: JSON.stringify({ mcpServers: remaining }, null, 2),
        error: new Error(
          `${t.added} · ${added.join(" · ")} — ${t.remaining} ${name} · ${errorDetail(error)}`,
        ),
      };
    }
  }
}
