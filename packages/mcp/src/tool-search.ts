import { searchCatalog } from "@earendil-works/pi-codemode/discovery";
import { defineTool } from "@earendil-works/pi-durable";
import { discoveryCatalog } from "@earendil-works/pi-durable/codemode";
import { int, obj, opt, str } from "@earendil-works/pi-schema";

export const toolSearch = defineTool({
  name: "tool_search",
  description:
    "Search for deferred MCP tools by capability or name and load the matches for this conversation.",
  callers: ["model"],
  replay: "safe",
  parameters: obj({
    query: str({ minLength: 1, maxLength: 512 }),
    limit: opt(int({ minimum: 1, maximum: 12 })),
  }),
  execute: async ({ query, limit }, api, context) => {
    const agent = await api.agent(context);
    const deferred = new Set(agent.deferred.map((tool) => tool.name));
    const catalog = discoveryCatalog(agent);
    const matches = searchCatalog(
      {
        tools: catalog.tools.filter((tool) => deferred.has(tool.name)),
        namespaces: catalog.namespaces,
      },
      query,
      limit ?? 5,
    );
    const descriptions = new Map(
      agent.deferred.map((tool) => [tool.name, tool.description] as const),
    );
    return {
      output: [
        {
          type: "text",
          text:
            matches.length === 0
              ? "No deferred tools matched."
              : [
                  `Loaded ${matches.length} tools:`,
                  ...matches.map((tool) => {
                    const firstLine = descriptions.get(tool.name)?.trim().split(/\r?\n/, 1)[0];
                    return firstLine ? `- ${tool.name}: ${firstLine}` : `- ${tool.name}`;
                  }),
                ].join("\n"),
        },
      ],
      control: { addTools: matches.map(({ name }) => name) },
    };
  },
});
