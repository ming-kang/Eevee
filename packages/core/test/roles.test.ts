import assert from "node:assert/strict";
import { test } from "node:test";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { AGENT_EXTENSIONS, BASE_EXTENSION, createCodemodeExtension } from "@eevee/agent";
import {
  buildRoleAgent,
  composeRoleInstructions,
  DEFAULT_ROUTER_INSTRUCTIONS,
  DEFAULT_WORKER_INSTRUCTIONS,
  ROUTER_EXTENSIONS,
  resolveRoleExtensions,
  resolveRoleToolFilters,
} from "../src/roles.ts";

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
      name: AGENT_EXTENSIONS.codingTools,
      tools: ["read", "write", "edit", "bash", "powershell", "ls", "find", "grep"].map(dummyTool),
    }),
  );
  return registry;
}

function removedToolNames(filter: ReturnType<typeof resolveRoleToolFilters>["tools"]): string[] {
  return (filter?.remove ?? []).map((tool) => tool.name);
}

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

test("Router defaults enable read write edit bash while codemode serves searches without advertising them", () => {
  const registry = policyRegistry();
  registry.install(createCodemodeExtension());
  const selection = { snapshot: registry.snapshot() };
  const routerDefault = resolveRoleExtensions("router", selection);
  assert.equal(
    routerDefault.some((extension) => extension.tools?.some((tool) => tool.name === "codemode")),
    false,
  );
  const defaultFilters = resolveRoleToolFilters("router", routerDefault);
  assert.deepEqual(removedToolNames(defaultFilters.tools), ["powershell", "ls", "find", "grep"]);
  assert.equal(defaultFilters.modelTools, null);
  const routerPolicy = { router: { codemode: true, write: false } };
  const router = resolveRoleExtensions("router", { ...selection, toolPolicy: routerPolicy });
  const worker = resolveRoleExtensions("worker", selection);
  assert.ok(router.some((extension) => extension.tools?.some((tool) => tool.name === "codemode")));
  assert.ok(worker.some((extension) => extension.tools?.some((tool) => tool.name === "codemode")));
  const routerFilters = resolveRoleToolFilters("router", router, routerPolicy);
  assert.deepEqual(removedToolNames(routerFilters.tools), ["write", "powershell"]);
  assert.deepEqual(removedToolNames(routerFilters.modelTools), ["ls", "find", "grep"]);
  const searchOverride = resolveRoleToolFilters("router", router, {
    router: { codemode: true, ls: true, bash: false, grep: false },
  });
  assert.deepEqual(removedToolNames(searchOverride.tools), ["bash", "powershell", "grep"]);
  assert.deepEqual(removedToolNames(searchOverride.modelTools), ["find"]);
  const filters = resolveRoleToolFilters("worker", worker);
  assert.deepEqual(removedToolNames(filters.tools), ["powershell"]);
  assert.deepEqual(removedToolNames(filters.modelTools), ["ls", "find", "grep"]);
  const explicit = resolveRoleToolFilters("worker", worker, {
    worker: { find: false, grep: true },
  });
  assert.deepEqual(removedToolNames(explicit.tools), ["powershell", "find"]);
  assert.deepEqual(removedToolNames(explicit.modelTools), ["ls"]);
});

test("composeRoleInstructions appends trimmed custom instructions and defaults omit stale protocols", () => {
  assert.equal(composeRoleInstructions("Base"), "Base");
  assert.equal(composeRoleInstructions("Base", "   "), "Base");
  assert.equal(
    composeRoleInstructions("Base", "  Custom rule.  "),
    "Base\n\nAdditional instructions:\nCustom rule.",
  );
  for (const instructions of [DEFAULT_ROUTER_INSTRUCTIONS, DEFAULT_WORKER_INSTRUCTIONS]) {
    assert.doesNotMatch(instructions, /ask_router|\breport tool\b|ticket read|worker read/);
  }
});

test("role configuration keeps explicit clears distinct from Worker model snapshots", () => {
  const model = { provider: "faux", modelId: "wide" };
  const filters = {
    extensions: [],
    tools: null,
    modelTools: null,
    registered: new Map(),
  };
  const cleared = buildRoleAgent(filters, {
    model: null,
    thinkingLevel: null,
    instructions: null,
  });
  assert.deepEqual(cleared, {
    extensions: [],
    tools: null,
    modelTools: null,
    model: null,
    thinkingLevel: null,
    instructions: null,
  });

  const snapshot = buildRoleAgent(filters, {
    model: { ...model, thinkingLevel: "high" },
    cwd: "/ws",
  });
  assert.deepEqual(snapshot.model, model);
  assert.equal(snapshot.thinkingLevel, "high");
  assert.equal(snapshot.cwd, "/ws");
  assert.equal("compaction" in snapshot, false);
  assert.equal("instructions" in snapshot, false);
});
