import {
  defineExtension,
  type Extension,
  type PromptInput,
  type Registry,
} from "@earendil-works/pi-durable";
import {
  type CallToolResult,
  type McpOutputSaver,
  type McpRequestOptions,
  type Tool as McpTool,
  mcpNamespace,
  mcpServerSummary,
} from "@earendil-works/pi-mcp";
import { DEFAULT_MCP_EXPOSURE, MCP_EXPOSURES, type McpServerEntry } from "./config.ts";
import { createMcpResourceTools, type McpResourceHost } from "./resources.ts";
import type { McpServerStatus } from "./snapshot.ts";
import { toolSearch } from "./tool-search.ts";
import { adaptMcpTools } from "./tools.ts";

export const MCP_EXTENSION = "eevee.mcp";
export const MCP_SERVER_EXTENSION_PREFIX = "eevee.mcp.";
export const MCP_SERVERS_CHARACTER_BUDGET = 4096;

export function mcpServerExtensionName(server: string): string {
  return `${MCP_SERVER_EXTENSION_PREFIX}${server}`;
}

export type McpServerExtensionEntry = {
  readonly server: string;
  readonly extension: Extension;
};

export type McpServerExtensionSource = {
  readonly name: string;
  readonly configEntry: McpServerEntry;
  readonly enabled: boolean;
  readonly status: McpServerStatus;
  readonly error?: string;
  readonly instructions?: string;
  readonly tools: readonly McpTool[];
  readonly hasResources: boolean;
  timeoutMs(): number;
  callTool(
    tool: string,
    args: Record<string, unknown>,
    options: McpRequestOptions,
  ): Promise<CallToolResult>;
};

function firstLine(text: string): string {
  return (text.split("\n", 1)[0] ?? "").trimEnd();
}

export function toolsMayArrive(status: McpServerStatus): boolean {
  return status === "connecting";
}

export function configuredExposures(entry: McpServerEntry): Set<string> {
  return new Set([
    entry.config.exposure ?? DEFAULT_MCP_EXPOSURE,
    ...Object.values(entry.config.toolExposure ?? {}),
  ]);
}

function exposureText(entry: McpServerEntry): string {
  const exposures = configuredExposures(entry);
  return MCP_EXPOSURES.filter((exposure) => exposures.has(exposure)).join("+");
}

export function renderMcpServersSection(
  connections: readonly McpServerExtensionSource[],
  input?: PromptInput,
): string | undefined {
  const activeExtensions =
    input?.agent?.extensions === undefined
      ? undefined
      : new Set(input.agent.extensions.map((ext) => ext.name));
  const servers = connections.filter(
    (conn) =>
      conn.enabled &&
      (activeExtensions === undefined || activeExtensions.has(mcpServerExtensionName(conn.name))),
  );
  if (servers.length === 0) return undefined;

  const guidance = ["MCP servers available to this conversation."];
  if (servers.some((conn) => configuredExposures(conn.configEntry).has("deferred"))) {
    guidance.push("Use tool_search to discover deferred MCP tools.");
  }

  const lines = servers.map((conn) => {
    const entry = conn.configEntry;
    const namespace = mcpNamespace(entry.name);
    const exposure = exposureText(entry);
    const summary = mcpServerSummary(entry.config.description, conn.instructions);
    let state: string;
    if (conn.status === "connected" || conn.status === "degraded") {
      const resourceNote = conn.hasResources ? ", resources" : "";
      const degradedNote =
        conn.status === "degraded" && conn.error !== undefined
          ? `, degraded: ${firstLine(conn.error)}`
          : "";
      state = `${conn.status}, ${conn.tools.length} tool${conn.tools.length === 1 ? "" : "s"}${resourceNote}${degradedNote}`;
    } else if (conn.status === "auth_required") {
      state = "auth required";
    } else if (conn.status === "failed") {
      state = `failed${conn.error === undefined ? "" : `: ${firstLine(conn.error)}`}`;
    } else {
      state = conn.status;
    }
    return `- ${namespace} (${exposure}; ${state})${summary === "" ? "" : `: ${summary}`}`;
  });
  const full = [...guidance, ...lines].join("\n");
  if (full.length <= MCP_SERVERS_CHARACTER_BUDGET) return full;
  const notice = "\n… MCP server index truncated.";
  return full.slice(0, MCP_SERVERS_CHARACTER_BUDGET - notice.length) + notice;
}

export function createMcpExtension(options: {
  readonly getConnections: () => readonly McpServerExtensionSource[];
  readonly host: McpResourceHost;
  readonly saveOutput: McpOutputSaver;
  readonly timeoutMs: number;
  readonly hasResourceServers?: boolean;
  readonly hasDeferredServers?: boolean;
}): Extension {
  const hasResourceServers =
    options.hasResourceServers ??
    options.getConnections().some((conn) => conn.enabled && conn.hasResources);
  const hasDeferredServers =
    options.hasDeferredServers ??
    options
      .getConnections()
      .some((conn) => conn.enabled && configuredExposures(conn.configEntry).has("deferred"));
  const tools = [
    ...(hasDeferredServers ? [toolSearch] : []),
    ...(hasResourceServers
      ? createMcpResourceTools({
          host: options.host,
          saveOutput: options.saveOutput,
          timeoutMs: options.timeoutMs,
        })
      : []),
  ];
  return defineExtension({
    name: MCP_EXTENSION,
    ...(tools.length > 0 ? { tools } : {}),
    sections: [
      {
        key: "mcp_servers",
        render: (input) => renderMcpServersSection(options.getConnections(), input),
      },
    ],
  });
}

export function createMcpServerExtensionEntry(options: {
  readonly connection: McpServerExtensionSource;
  readonly saveOutput: McpOutputSaver;
}): McpServerExtensionEntry {
  const { connection, saveOutput } = options;
  const entry = connection.configEntry;
  const summary = mcpServerSummary(entry.config.description, connection.instructions);
  const instructions = connection.instructions;
  const extension = defineExtension({
    name: mcpServerExtensionName(entry.name),
    namespace: {
      name: mcpNamespace(entry.name),
      description: summary || `MCP server ${entry.name}`,
      ...(instructions === undefined ? {} : { instructions }),
      ...(toolsMayArrive(connection.status) ? { pending: true } : {}),
    },
    tools: adaptMcpTools({
      server: entry.name,
      tools: connection.tools,
      config: entry.config,
      timeoutMs: connection.timeoutMs(),
      callTool: (tool, args, reqOptions) => connection.callTool(tool, args, reqOptions),
      saveOutput,
    }),
  });
  return { server: entry.name, extension };
}

type RegistryBinding = {
  readonly registry: Registry;
  readonly installed: Map<string, Extension>;
};

export class McpRegistryBindings {
  private readonly bindings = new Set<RegistryBinding>();

  bind(registry: Registry, getExtensions: () => readonly Extension[]): () => void {
    const binding: RegistryBinding = { registry, installed: new Map() };
    this.bindings.add(binding);
    this.publishTo(binding, getExtensions());
    return () => {
      if (!this.bindings.delete(binding)) return;
      for (const name of binding.installed.keys()) registry.uninstall({ name });
      binding.installed.clear();
    };
  }

  publishAll(getExtensions: () => readonly Extension[]): void {
    if (this.bindings.size === 0) return;
    const extensions = getExtensions();
    for (const binding of [...this.bindings]) {
      try {
        this.publishTo(binding, extensions);
      } catch {
        // A registry may reject an update while tearing down; later state changes republish.
      }
    }
  }

  private publishTo(binding: RegistryBinding, desired: readonly Extension[]): void {
    const desiredNames = new Set<string>();
    for (const extension of desired) {
      desiredNames.add(extension.name);
      if (binding.installed.get(extension.name) !== extension) {
        binding.registry.install(extension);
        binding.installed.set(extension.name, extension);
      }
    }
    for (const name of [...binding.installed.keys()]) {
      if (!desiredNames.has(name)) {
        binding.registry.uninstall({ name });
        binding.installed.delete(name);
      }
    }
  }
}
