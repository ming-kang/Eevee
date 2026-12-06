import {
  ROUTER_TOGGLEABLE_TOOLS,
  type ToolsSettings,
  WORKER_DEFAULT_DISABLED_TOOLS,
  WORKER_TOGGLEABLE_TOOLS,
} from "@eevee/protocol";

export type ToolsEditorVariant = "global" | "project";
export type ToolRole = "router" | "worker";

export function defaultToolEnabled(role: ToolRole, name: string): boolean {
  return role === "router" || !WORKER_DEFAULT_DISABLED_TOOLS.some((tool) => tool === name);
}

export function isToggleableTool(role: ToolRole, name: string): boolean {
  const tools: readonly string[] =
    role === "router" ? ROUTER_TOGGLEABLE_TOOLS : WORKER_TOGGLEABLE_TOOLS;
  return tools.includes(name);
}

function cleanToolMap(
  role: ToolRole,
  overrides: Readonly<Record<string, boolean>> | undefined,
  global: boolean,
): Record<string, boolean> | undefined {
  if (!overrides) return undefined;
  const next: Record<string, boolean> = {};
  for (const [name, enabled] of Object.entries(overrides)) {
    if (global && isToggleableTool(role, name) && enabled === defaultToolEnabled(role, name)) {
      continue;
    }
    next[name] = enabled;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function cleanToolsSettings(
  value: ToolsSettings | undefined,
  global: boolean,
): ToolsSettings | undefined {
  if (!value) return undefined;
  const router = cleanToolMap("router", value.router, global);
  const worker = cleanToolMap("worker", value.worker, global);
  if (!router && !worker) return undefined;
  return {
    ...(router ? { router } : {}),
    ...(worker ? { worker } : {}),
  };
}

export function hasToolsOverrides(value: ToolsSettings | undefined): boolean {
  if (!value) return false;
  return [value.router, value.worker].some(
    (section) => section !== undefined && Object.keys(section).length > 0,
  );
}
