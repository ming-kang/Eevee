import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { AGENT_EXTENSIONS, BASE_EXTENSION, createCodemodeExtension } from "@eevee/agent";
import {
  DEFAULT_ROUTER_INSTRUCTIONS,
  DEFAULT_WORKER_INSTRUCTIONS,
  parseModelSpec,
  ROUTER_COLLAB_TOOLS,
  ROUTER_EXTENSION,
  ROUTER_EXTENSIONS,
  ROUTER_MEMORY_EXTENSION,
  ROUTER_PREAMBLE,
  resolveRoleExtensions,
  resolveRoleToolFilters,
  WORKER_COLLAB_TOOLS,
  WORKER_EXTENSION,
  WORKER_EXTENSIONS,
  WORKER_PREAMBLE,
} from "../src/index.ts";

function dummyTool(name: string) {
  return defineTool({
    name,
    description: name,
    parameters: obj({}),
    execute: async () => ({ output: [] }),
  });
}

function policyRegistry() {
  const registry = createRegistry();
  registry.install(defineExtension({ name: BASE_EXTENSION }));
  registry.install(
    defineExtension({
      name: AGENT_EXTENSIONS.readonlyTools,
      tools: ["read", "ls", "find", "grep"].map(dummyTool),
    }),
  );
  registry.install(
    defineExtension({
      name: AGENT_EXTENSIONS.codingTools,
      tools: ["read", "write", "edit", "bash", "powershell", "ls", "find", "grep"].map(dummyTool),
    }),
  );
  return registry;
}

function removedToolNames(filter: ReturnType<typeof resolveRoleToolFilters>["tools"]): string[] {
  return (filter?.remove ?? []).map((tool) => tool.name);
}

test("Role extension candidates preserve prompt-cache order before tool policy", () => {
  assert.deepEqual(ROUTER_EXTENSIONS, [
    AGENT_EXTENSIONS.codingTools,
    AGENT_EXTENSIONS.codemode,
    AGENT_EXTENSIONS.tasks,
    ROUTER_MEMORY_EXTENSION,
    AGENT_EXTENSIONS.cachedCompaction,
    ROUTER_EXTENSION,
  ]);
  assert.equal(new Set<string>(ROUTER_EXTENSIONS).has(AGENT_EXTENSIONS.readonlyTools), false);
  assert.deepEqual(WORKER_EXTENSIONS, [
    AGENT_EXTENSIONS.codingTools,
    AGENT_EXTENSIONS.codemode,
    AGENT_EXTENSIONS.tasks,
    AGENT_EXTENSIONS.cachedCompaction,
    WORKER_EXTENSION,
  ]);
  assert.equal(new Set<string>(WORKER_EXTENSIONS).has(AGENT_EXTENSIONS.readonlyTools), false);
  assert.deepEqual(ROUTER_COLLAB_TOOLS, [
    "ticket",
    "worker",
    "report",
    "today",
    "ask_user",
    "memory",
  ]);
  assert.deepEqual(WORKER_COLLAB_TOOLS, ["ticket", "report", "history", "ask_router"]);
});

test("role preambles define identity concisely and default instructions omit redundant identity", () => {
  assert.ok(ROUTER_PREAMBLE.startsWith("You are Router,"));
  assert.match(WORKER_PREAMBLE, /coding agent.*Worker.*one Ticket/);
  assert.match(WORKER_PREAMBLE, /Direct user instructions take priority/);
  assert.equal(DEFAULT_ROUTER_INSTRUCTIONS.includes("You are"), false);
  assert.equal(DEFAULT_WORKER_INSTRUCTIONS.includes("You are"), false);
  assert.doesNotMatch(DEFAULT_ROUTER_INSTRUCTIONS, /\b(?:note|ticket|worker)\(/);
  assert.ok(DEFAULT_ROUTER_INSTRUCTIONS.includes("Use ticket create"));
  assert.ok(DEFAULT_ROUTER_INSTRUCTIONS.includes("Use worker start"));
  assert.ok(DEFAULT_ROUTER_INSTRUCTIONS.includes("Review each report separately"));
  assert.ok(DEFAULT_ROUTER_INSTRUCTIONS.includes("Report review is not overall Ticket acceptance"));
  assert.ok(
    DEFAULT_ROUTER_INSTRUCTIONS.includes("pending or rejected reports cannot support acceptance"),
  );
  assert.ok(DEFAULT_WORKER_INSTRUCTIONS.includes("Use ask_router"));
  assert.ok(DEFAULT_WORKER_INSTRUCTIONS.includes("then wait for its answer"));
  assert.ok(DEFAULT_WORKER_INSTRUCTIONS.includes("Do not poll"));
  assert.ok(DEFAULT_WORKER_INSTRUCTIONS.includes("one report for this delegation"));
  assert.equal(DEFAULT_WORKER_INSTRUCTIONS.includes("message_router"), false);
});

test("parseModelSpec splits provider from model id and validates the catalog", () => {
  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const models = createModels();
  models.setProvider(faux.provider);

  assert.deepEqual(parseModelSpec(`${faux.provider.id}/faux-1`, models), {
    provider: faux.provider.id,
    modelId: "faux-1",
  });
  assert.equal(parseModelSpec("missing-slash", models), undefined);
  assert.equal(parseModelSpec(`${faux.provider.id}/missing`, models), undefined);
  assert.equal(parseModelSpec("missing/faux-1", models), undefined);
});

test("resolveRoleExtensions appends installed MCP extensions named by the MCP source", () => {
  const registry = createRegistry();
  for (const name of [BASE_EXTENSION, ...ROUTER_EXTENSIONS, "eevee.mcp", "eevee.mcp.alpha"]) {
    registry.install(defineExtension({ name }));
  }
  const mcp = { extensionNamesFor: () => ["eevee.mcp", "eevee.mcp.alpha", "eevee.mcp.missing"] };
  const allRouterTools = {
    snapshot: registry.snapshot(),
    toolPolicy: { router: { codemode: true } },
  };

  assert.deepEqual(
    resolveRoleExtensions("router", { ...allRouterTools, mcp }).map((extension) => extension.name),
    [BASE_EXTENSION, ...ROUTER_EXTENSIONS, "eevee.mcp", "eevee.mcp.alpha"],
  );
  assert.deepEqual(
    resolveRoleExtensions("router", allRouterTools).map((extension) => extension.name),
    [BASE_EXTENSION, ...ROUTER_EXTENSIONS],
  );
  const perRoleRegistry = createRegistry();
  for (const name of [
    BASE_EXTENSION,
    "eevee.mcp",
    "eevee.mcp.router-only",
    "eevee.mcp.worker-only",
  ]) {
    perRoleRegistry.install(defineExtension({ name }));
  }
  const perRoleMcp = {
    extensionNamesFor: (role: "router" | "worker") => [
      "eevee.mcp",
      role === "router" ? "eevee.mcp.router-only" : "eevee.mcp.worker-only",
    ],
  };
  const namesFor = (role: "router" | "worker") =>
    resolveRoleExtensions(role, { snapshot: perRoleRegistry.snapshot(), mcp: perRoleMcp }).map(
      (ext) => ext.name,
    );
  assert.deepEqual(namesFor("router"), [BASE_EXTENSION, "eevee.mcp", "eevee.mcp.router-only"]);
  assert.deepEqual(namesFor("worker"), [BASE_EXTENSION, "eevee.mcp", "eevee.mcp.worker-only"]);
});

test("resolveRoleToolFilters applies Worker defaults and per-tool overrides", () => {
  const registry = policyRegistry();
  const extensions = resolveRoleExtensions("worker", { snapshot: registry.snapshot() });
  const defaults = resolveRoleToolFilters("worker", extensions);
  assert.deepEqual(removedToolNames(defaults.tools), ["powershell", "ls", "find", "grep"]);
  assert.equal(defaults.modelTools, null);

  const powerShellWithoutBash = resolveRoleToolFilters("worker", extensions, {
    worker: { powershell: true, bash: false },
  });
  assert.deepEqual(removedToolNames(powerShellWithoutBash.tools), ["bash", "ls", "find", "grep"]);

  const withGrep = resolveRoleToolFilters("worker", extensions, {
    worker: { grep: true },
  });
  assert.deepEqual(removedToolNames(withGrep.tools), ["powershell", "ls", "find"]);
});

test("codemode serves Router and Worker and searches can be called without advertising them", () => {
  const registry = policyRegistry();
  registry.install(createCodemodeExtension());
  const selection = { snapshot: registry.snapshot() };
  const routerDefault = resolveRoleExtensions("router", selection);
  assert.equal(
    routerDefault.some((extension) => extension.tools?.some((tool) => tool.name === "codemode")),
    false,
  );
  const defaultFilters = resolveRoleToolFilters("router", routerDefault);
  assert.deepEqual(removedToolNames(defaultFilters.tools), [
    "write",
    "edit",
    "bash",
    "powershell",
    "ls",
    "find",
    "grep",
  ]);
  assert.equal(defaultFilters.modelTools, null);
  const routerPolicy = { router: { codemode: true } };
  const router = resolveRoleExtensions("router", { ...selection, toolPolicy: routerPolicy });
  const worker = resolveRoleExtensions("worker", selection);
  assert.ok(router.some((extension) => extension.tools?.some((tool) => tool.name === "codemode")));
  assert.ok(worker.some((extension) => extension.tools?.some((tool) => tool.name === "codemode")));
  const routerFilters = resolveRoleToolFilters("router", router, routerPolicy);
  assert.deepEqual(removedToolNames(routerFilters.tools), ["write", "edit", "bash", "powershell"]);
  assert.deepEqual(removedToolNames(routerFilters.modelTools), ["ls", "find", "grep"]);
  const filters = resolveRoleToolFilters("worker", worker);
  assert.deepEqual(removedToolNames(filters.tools), ["powershell"]);
  assert.deepEqual(removedToolNames(filters.modelTools), ["ls", "find", "grep"]);
  const explicit = resolveRoleToolFilters("worker", worker, {
    worker: { find: false, grep: true },
  });
  assert.deepEqual(removedToolNames(explicit.tools), ["powershell", "find"]);
  assert.deepEqual(removedToolNames(explicit.modelTools), ["ls"]);
});
