import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tool } from "@earendil-works/pi-ai";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  createCodemodeExtension,
  createCodingToolsExtension,
  createReadonlyToolsExtension,
  createTasksExtension,
} from "@eevee/agent";
import {
  createRouterExtension,
  createWorkerExtension,
  DEFAULT_PROJECT_LIMITS,
  type ProjectConfig,
} from "@eevee/core";
import { adaptMcpTools, createMcpResourceTools, McpConnectionPool, McpView } from "@eevee/mcp";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findSchemaIssues(node: unknown, path = "$"): string[] {
  if (!isRecord(node)) return [];
  const issues: string[] = [];
  if (typeof node.type !== "string") {
    issues.push(`${path}: missing explicit string "type"`);
  }
  for (const forbidden of ["const", "anyOf", "oneOf", "allOf", "not"]) {
    if (forbidden in node) issues.push(`${path}.${forbidden}`);
  }
  if (isRecord(node.properties)) {
    for (const [key, value] of Object.entries(node.properties)) {
      issues.push(...findSchemaIssues(value, `${path}.properties.${key}`));
    }
  }
  if (node.items !== undefined) {
    issues.push(...findSchemaIssues(node.items, `${path}.items`));
  }
  return issues;
}

function assertProviderCompatibleTool(tool: ToolRegistration): void {
  const schema = tool.parameters as Record<string, unknown>;
  assert.equal(
    schema.type,
    "object",
    `tool "${tool.name}" must declare root type "object" (got ${JSON.stringify(schema.type)})`,
  );
  assert.ok(isRecord(schema.properties), `tool "${tool.name}" must declare root properties object`);
  assert.deepEqual(
    findSchemaIssues(schema),
    [],
    `tool "${tool.name}" has provider-incompatible schema nodes`,
  );
  assert.doesNotThrow(
    () => makeStrictJsonSchema(tool.parameters as Tool["parameters"]),
    `tool "${tool.name}" must be compatible with strict JSON-schema constrained sampling`,
  );
}

test("all built-in Eevee tools expose cross-provider strict-compatible object parameter schemas", async () => {
  const config = (): ProjectConfig => ({
    title: "Schema Check",
    workspaces: ["."],
    limits: DEFAULT_PROJECT_LIMITS,
    modelSlots: {},
    modelProfiles: { profiles: [] },
    skillPolicy: {},
  });
  const router = createRouterExtension({
    config,
    create: async () => {
      throw new Error("unused");
    },
    update: async () => {
      throw new Error("unused");
    },
    send: async () => {
      throw new Error("unused");
    },
  });
  const worker = createWorkerExtension({ config, restoreCheckpoint: () => undefined });
  const coding = createCodingToolsExtension({ powerShell: true, searchTools: true });
  const readonlyTools = createReadonlyToolsExtension();
  const tasks = createTasksExtension();
  const codemode = createCodemodeExtension();
  const pool = new McpConnectionPool({ clientInfo: { name: "test", version: "0.0.0" } });
  const mcpView = new McpView({ pool });
  const mcpResources = createMcpResourceTools({
    host: {
      listResourceServers: () => [],
      listResources: async () => [],
      listResourcesPage: async () => ({ resources: [] }),
      listResourceTemplates: async () => [],
      listResourceTemplatesPage: async () => ({ resourceTemplates: [] }),
      readResource: async () => ({ contents: [] }),
    },
  });

  try {
    const allTools: ToolRegistration[] = [
      ...(router.tools ?? []),
      ...(worker.tools ?? []),
      ...(coding.tools ?? []),
      ...(readonlyTools.tools ?? []),
      ...(tasks.tools ?? []),
      ...(codemode.tools ?? []),
      ...(mcpView.extension().tools ?? []),
      ...mcpResources,
    ];
    assert.ok(allTools.length >= 21, `expected at least 21 built-in tools, got ${allTools.length}`);
    for (const tool of allTools) {
      assertProviderCompatibleTool(tool);
      if (["ticket", "today", "worker"].includes(tool.name)) {
        const parameters = tool.parameters;
        assert.ok(isRecord(parameters) && isRecord(parameters.properties));
        for (const [field, schema] of Object.entries(parameters.properties)) {
          assert.ok(
            isRecord(schema) && typeof schema.description === "string" && schema.description,
            `${tool.name}.${field} must describe its parameter`,
          );
        }
      }
    }
    const properties = (name: string, tools: readonly ToolRegistration[]) => {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool && isRecord(tool.parameters) && isRecord(tool.parameters.properties));
      return tool.parameters.properties;
    };
    const actions = (schema: unknown) => (isRecord(schema) ? schema.enum : undefined);
    assert.deepEqual(actions(properties("ticket", router.tools ?? []).action), [
      "list",
      "create",
      "read",
      "update",
      "review",
    ]);
    assert.deepEqual(actions(properties("worker", router.tools ?? []).action), [
      "start",
      "send",
      "stop",
    ]);
    assert.deepEqual(actions(properties("today", router.tools ?? []).action), [
      "read",
      "search",
      "edit",
    ]);
    assert.equal(
      (router.tools ?? []).some((tool) => tool.name === "note"),
      false,
    );
    assert.equal("accepted" in properties("ticket", router.tools ?? []), true);
    assert.equal("accepted" in properties("worker", router.tools ?? []), false);
    assert.equal("accepted" in properties("ticket", worker.tools ?? []), false);
    assert.equal("ticketId" in properties("ticket", worker.tools ?? []), false);
  } finally {
    await mcpView.close();
    await pool.close();
  }
});

test("adapted MCP tools expose cross-provider strict-compatible nested parameter schemas", () => {
  const tools = adaptMcpTools({
    server: "fixtures",
    config: { command: "unused", exposure: "direct" },
    timeoutMs: 1_000,
    callTool: async () => ({ content: [] }),
    tools: [
      {
        name: "nested_schema",
        inputSchema: {
          type: "object",
          properties: {
            records: {
              items: {
                properties: {
                  label: { anyOf: [{ type: "string" }, { type: "null" }] },
                  action: { const: "edit" },
                  mode: { enum: ["fast", "safe"] },
                },
              },
            },
          },
        },
      },
    ],
  });
  assert.equal(tools.length, 1);
  for (const tool of tools) assertProviderCompatibleTool(tool);
});
