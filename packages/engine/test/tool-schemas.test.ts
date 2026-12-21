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
  createRouterHistoryExtension,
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
  const worker = createWorkerExtension({ config });
  const coding = createCodingToolsExtension({ powerShell: true, searchTools: true });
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
    const history = createRouterHistoryExtension(() => {
      throw new Error("unused");
    });
    const routerTools = [...(router.tools ?? []), ...(history.tools ?? [])];
    const workerTools = worker.tools ?? [];
    const description = (name: string) =>
      routerTools.find((tool) => tool.name === name)?.description ?? "";
    assert.match(description("ticket"), /stop .*only when the user asks/);
    assert.match(description("history"), /read the original before relying/);
    assert.deepEqual(
      routerTools.map((tool) => tool.name),
      [
        "ticket",
        "worker",
        "report",
        "today",
        "ask_user",
        "withdraw_question",
        "end_turn",
        "history",
      ],
    );
    assert.deepEqual(
      workerTools.map((tool) => tool.name),
      ["ticket", "report", "history", "ask_router"],
    );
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
    const properties = (name: string, tools: readonly ToolRegistration[]) => {
      const tool = tools.find((item) => item.name === name);
      assert.ok(tool && isRecord(tool.parameters) && isRecord(tool.parameters.properties));
      return tool.parameters.properties;
    };
    const actions = (schema: unknown) => (isRecord(schema) ? schema.enum : undefined);
    assert.deepEqual(actions(properties("history", routerTools).action), [
      "browse",
      "search",
      "read",
    ]);
    assert.deepEqual(actions(properties("history", workerTools).action), ["search", "read"]);
    const routerTicket = properties("ticket", routerTools);
    assert.deepEqual(actions(routerTicket.action), [
      "list",
      "create",
      "read",
      "edit",
      "reopen",
      "accept",
      "stop",
    ]);
    assert.deepEqual(Object.keys(routerTicket), [
      "action",
      "ticketId",
      "title",
      "body",
      "todos",
      "profile",
      "check",
      "uncheck",
      "expectedRevision",
      "reportWorkers",
      "artifacts",
      "conclusion",
      "rechecked",
      "revision",
      "item",
    ]);
    const routerWorker = properties("worker", routerTools);
    assert.deepEqual(Object.keys(routerWorker), [
      "action",
      "ticketId",
      "title",
      "prompt",
      "profile",
      "history",
      "workerId",
      "message",
      "turns",
      "offset",
    ]);
    assert.deepEqual(actions(routerWorker.action), ["start", "send", "stop", "read", "trace"]);
    const routerReport = properties("report", routerTools);
    assert.deepEqual(Object.keys(routerReport), [
      "action",
      "ticketId",
      "workerId",
      "before",
      "description",
      "expectedRevision",
    ]);
    assert.deepEqual(actions(routerReport.action), [
      "list",
      "read",
      "approve",
      "reject",
      "describe",
    ]);
    const today = properties("today", routerTools);
    assert.deepEqual(actions(today.action), ["read", "search", "add", "edit", "remove"]);
    assert.ok(!("remove" in today));
    const ask = properties("ask_user", routerTools);
    assert.deepEqual(Object.keys(ask), ["ticketId", "questions"]);
    assert.deepEqual(Object.keys(properties("withdraw_question", routerTools)), ["questionId"]);
    const workerTicket = properties("ticket", workerTools);
    assert.deepEqual(actions(workerTicket.action), ["read", "progress", "outcome"]);
    assert.deepEqual(Object.keys(workerTicket), ["action", "section", "text", "value"]);
    const reports = properties("report", workerTools);
    assert.deepEqual(actions(reports.action), ["list", "read"]);
    assert.deepEqual(Object.keys(reports), ["action", "workerId", "before"]);
    assert.deepEqual(Object.keys(properties("history", workerTools)), [
      "action",
      "workerId",
      "query",
      "limit",
      "from",
      "to",
      "offset",
    ]);
    assert.deepEqual(Object.keys(properties("ask_router", workerTools)), ["question"]);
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
