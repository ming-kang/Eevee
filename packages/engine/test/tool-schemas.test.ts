import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tool } from "@earendil-works/pi-ai";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  createCodemodeExtension,
  createCodingToolsExtension,
  createTasksExtension,
} from "@eevee/agent";
import {
  createRouterExtension,
  createWorkerExtension,
  DEFAULT_PROJECT_LIMITS,
  type ProjectConfig,
} from "@eevee/core";
import { adaptMcpTools, createMcpResourceTools, McpConnectionPool, McpView } from "@eevee/mcp";
import { WORKER_PROFILES } from "@eevee/protocol";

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
    workDir: "/project/work",
    workspaces: [{ key: "ws-1", path: ".", binding: 1 }],
    limits: DEFAULT_PROJECT_LIMITS,
    modelSlots: {},
    skillPolicy: {},
  });
  const router = createRouterExtension({
    config,
    getIndex: () => {
      throw new Error("unused");
    },
    mutate: async () => {
      throw new Error("unused");
    },
    closeWorker: async () => {
      throw new Error("unused");
    },
    send: async () => {
      throw new Error("unused");
    },
  });
  const worker = createWorkerExtension({ config });
  const coding = createCodingToolsExtension({ powerShell: true, searchTools: true });
  const tasks = createTasksExtension();
  const codemode = createCodemodeExtension();
  const pool = new McpConnectionPool({ clientInfo: { name: "test", version: "0.0.0" } });
  const mcpView = new McpView({ pool });
  const mcpResources = createMcpResourceTools({
    host: {
      listResourceServers: () => [],
      listResourcesPage: async () => ({ resources: [] }),
      listResourceTemplatesPage: async () => ({ resourceTemplates: [] }),
      readResource: async () => ({ contents: [] }),
    },
  });

  try {
    const routerTools = router.tools ?? [];
    const workerTools = worker.tools ?? [];
    for (const tool of [...routerTools, ...workerTools]) {
      assert.ok(tool.description.trim(), `${tool.name} needs a description`);
      if (tool.name !== "history" && tool.name !== "open")
        assert.deepEqual(tool.callers, ["model"], tool.name);
    }
    assert.deepEqual(
      new Set(workerTools.map((tool) => tool.name)),
      new Set(["history", "message_router", "end_turn", "open"]),
    );
    assert.equal(
      routerTools.some((tool) => tool.name === "open"),
      true,
    );
    for (const tools of [routerTools, workerTools]) {
      const openTool = tools.find((tool) => tool.name === "open");
      assert.ok(openTool);
      assert.equal(openTool.callers, undefined);
      assert.ok(isRecord(openTool.parameters));
      const openProperties = openTool.parameters.properties as Record<string, unknown>;
      for (const field of ["ref", "as", "offset", "limit"])
        assert.ok(field in openProperties, `open missing parameter ${field}`);
      const endTurn = tools.find((tool) => tool.name === "end_turn");
      assert.ok(endTurn && isRecord(endTurn.parameters));
      assert.deepEqual(endTurn.parameters.properties, {});
    }
    const messageRouter = workerTools.find((tool) => tool.name === "message_router");
    assert.ok(messageRouter);
    const messageParameters = messageRouter.parameters as Record<string, unknown>;
    const messageProperties = messageParameters.properties as Record<string, unknown>;
    assert.deepEqual(Object.keys(messageProperties), ["message"]);
    const routerActions = routerTools
      .filter((tool) => tool.name === "ticket" || tool.name === "worker")
      .map((tool) => {
        const parameters = tool.parameters as Record<string, unknown>;
        const properties = parameters.properties as Record<string, Record<string, unknown>>;
        return properties.action?.enum;
      });
    assert.deepEqual(routerActions, [
      ["open", "edit", "close", "list"],
      ["start", "send", "close"],
    ]);
    for (const tool of routerTools) {
      if (tool.name !== "ticket" && tool.name !== "worker") continue;
      const parameters = tool.parameters as Record<string, unknown>;
      const properties = parameters.properties as Record<string, unknown>;
      if (tool.name === "ticket") {
        assert.doesNotMatch(JSON.stringify(parameters), /profile/i);
        for (const field of [
          "action",
          "ticketId",
          "content",
          "revision",
          "edits",
          "guidance",
          "query",
        ])
          assert.ok(field in properties, `ticket tool missing parameter ${field}`);
        assert.equal(properties.oldText, undefined);
        assert.equal(properties.newText, undefined);
        for (const field of ["revision", "edits", "guidance"]) {
          const fieldSchema = properties[field];
          assert.ok(
            isRecord(fieldSchema) &&
              typeof fieldSchema.description === "string" &&
              fieldSchema.description,
            `ticket.${field} needs a description`,
          );
        }
        continue;
      }
      const serialized = JSON.stringify(properties.profile);
      assert.match(serialized, /Required for start only/);
      for (const profile of WORKER_PROFILES) {
        assert.equal(serialized.includes(profile), false, serialized);
      }
    }
    const allTools: ToolRegistration[] = [
      ...routerTools,
      ...workerTools,
      ...(coding.tools ?? []),
      ...(tasks.tools ?? []),
      ...(codemode.tools ?? []),
      ...(mcpView.extension().tools ?? []),
      ...mcpResources,
    ];
    for (const tool of [...routerTools, ...workerTools]) {
      const parameters = tool.parameters;
      assert.ok(isRecord(parameters) && isRecord(parameters.properties));
      for (const [field, schema] of Object.entries(parameters.properties)) {
        assert.ok(
          isRecord(schema) && typeof schema.description === "string" && schema.description,
          `${tool.name}.${field} must describe its parameter`,
        );
      }
    }
    for (const tool of allTools) assertProviderCompatibleTool(tool);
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
