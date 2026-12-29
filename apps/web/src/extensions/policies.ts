import {
  DEFAULT_MCP_EXPOSURE,
  type McpExposure,
  type McpServerConfigPayload,
  type McpServerRoles,
  type McpStateResponse,
  type SkillEntry,
  type SkillsListResponse,
  type SkillTriggerMode,
} from "@eevee/protocol";

export function matchingSkills(skills: SkillEntry[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return skills;
  return skills.filter(({ name, description, path }) => {
    const text = `${name} ${description} ${path}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function globalPolicy(
  latest: SkillsListResponse,
  skill: SkillEntry,
  mode: SkillTriggerMode,
) {
  const current = latest.skills.find(({ name }) => name === skill.name);
  if (
    !current ||
    current.path !== skill.path ||
    current.defaultMode !== skill.defaultMode ||
    (current.effectiveMode !== skill.effectiveMode && current.effectiveMode !== mode)
  )
    return;
  const policy = { ...latest.globalPolicy, [skill.name]: mode };
  if (mode === current.defaultMode) delete policy[skill.name];
  return policy;
}

export function serverNames(state: McpStateResponse) {
  return [...new Set([...Object.keys(state.servers), ...state.status.map(({ name }) => name)])];
}

export function serverConfig(state: McpStateResponse, name: string) {
  return Object.hasOwn(state.servers, name) ? state.servers[name] : undefined;
}

export function withEnabled(config: McpServerConfigPayload, enabled: boolean) {
  const { enabled: _, ...rest } = config;
  return enabled ? rest : { ...rest, enabled: false };
}

export function withRole(
  config: McpServerConfigPayload,
  role: keyof McpServerRoles,
  enabled: boolean,
) {
  const { roles, ...rest } = config;
  const next = { ...roles, [role]: enabled };
  if (enabled) delete next[role];
  return Object.keys(next).length ? { ...rest, roles: next } : rest;
}

export function withExposure(config: McpServerConfigPayload, exposure: McpExposure) {
  const { exposure: _, ...rest } = config;
  return exposure === DEFAULT_MCP_EXPOSURE ? rest : { ...rest, exposure };
}

export function withToolExposure(config: McpServerConfigPayload, name: string, value: McpExposure) {
  const { toolExposure, ...rest } = config;
  const next = { ...toolExposure, [name]: value };
  const patterned = Object.keys(next).some((key) => key.includes("*"));
  if (!patterned && value === (config.exposure ?? DEFAULT_MCP_EXPOSURE)) delete next[name];
  return Object.keys(next).length ? { ...rest, toolExposure: next } : rest;
}
