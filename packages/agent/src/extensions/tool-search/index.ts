import {
  defineExtension,
  type Extension,
  type ToolNamespace,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { namespacesOf } from "@earendil-works/pi-durable/codemode";
import {
  createToolSearchTool as createUpstreamToolSearchTool,
  DEFAULT_TOOL_SEARCH_LIMIT,
  TOOL_SEARCH_TOOL_NAME,
  type ToolSearchToolDetails,
} from "@earendil-works/pi-durable/tool-search";
import { withToolPromptMeta } from "../../context/tool-meta.ts";

export type { ToolSearchToolDetails };
export { DEFAULT_TOOL_SEARCH_LIMIT, TOOL_SEARCH_TOOL_NAME };

export const TOOL_SEARCH_EXTENSION = "eevee.tool-search";

function formatNamespaceText(namespace: ToolNamespace | undefined): string {
  if (namespace === undefined) return "";
  return [namespace.name, namespace.description, namespace.instructions ?? ""]
    .filter((part) => part.trim() !== "")
    .join(" ");
}

export function createToolSearchTool(): ReturnType<typeof createUpstreamToolSearchTool> {
  const upstream = createUpstreamToolSearchTool();
  return withToolPromptMeta(
    {
      ...upstream,
      async execute(args, api, context) {
        let originalDeferred: readonly ToolRegistration[] = [];
        const wrappedAgent = async (ctx: typeof context) => {
          const agent = await api.agent(ctx);
          originalDeferred = agent.deferred;
          const namespaces = namespacesOf(agent.extensions);
          return {
            ...agent,
            deferred: agent.deferred.map((tool) => {
              const nsText = formatNamespaceText(namespaces.get(tool.name));
              if (nsText === "") return tool;
              return {
                ...tool,
                description: `${tool.description}\n\n${nsText}`,
              };
            }),
          };
        };
        const wrappedApi = new Proxy(api, {
          get(target, prop, receiver) {
            if (prop === "agent") return wrappedAgent;
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const result = await upstream.execute(args, wrappedApi, context);
        if ("kind" in result) return result;
        const loaded = (result.details as ToolSearchToolDetails | undefined)?.loaded;
        if (!Array.isArray(loaded) || loaded.length === 0) return result;
        const lines = loaded.map((name) => {
          const description =
            originalDeferred.find((tool) => tool.name === name)?.description ?? "";
          return `- ${name}: ${description.trim().split(/\r?\n/)[0]}`;
        });
        return {
          ...result,
          output: [
            {
              type: "text",
              text: `Loaded ${loaded.length} tool${loaded.length === 1 ? "" : "s"}. They are available from your next call:\n${lines.join("\n")}`,
            },
          ],
        };
      },
    },
    {
      promptSnippet: "Search for deferred tools that are not loaded yet and load the matches",
      promptGuidelines: [
        "Use tool_search to discover and load deferred tools (including MCP server tools listed in mcp_servers) before calling them directly.",
      ],
    },
  );
}

export function createToolSearchExtension(): Extension {
  return defineExtension({
    name: TOOL_SEARCH_EXTENSION,
    tools: [createToolSearchTool()],
  });
}
