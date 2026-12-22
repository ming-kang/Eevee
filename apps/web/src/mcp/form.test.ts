import assert from "node:assert/strict";
import { test } from "node:test";
import { translate } from "../i18n-core.ts";
import {
  emptyMcpForm,
  joinCommandLine,
  mcpConfigFromForm,
  mcpFormFromConfig,
  mcpNameIssue,
  parseMcpServersJson,
  roleEnabled,
  splitCommandLine,
  withEnabled,
  withRole,
  withServerExposure,
  withToolExposure,
} from "./form.ts";

const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
  translate("en", key, params);

test("round-trips a stdio server without losing advanced fields", () => {
  const form = mcpFormFromConfig({
    type: "stdio",
    command: "npx",
    args: ["-y", "server"],
    env: { TOKEN: "secret" },
    cwd: "/srv",
    description: "Local tools",
    enabled: false,
    exposure: "deferred",
    timeout: 30,
  });
  assert.equal(form.commandLine, "npx -y server");
  assert.deepEqual(mcpConfigFromForm(form, t), {
    timeout: 30,
    description: "Local tools",
    enabled: false,
    exposure: "deferred",
    type: "stdio",
    command: "npx",
    args: ["-y", "server"],
    env: { TOKEN: "secret" },
    cwd: "/srv",
  });
});

test("round-trips an http server and rejects bad urls", () => {
  const form = mcpFormFromConfig({
    type: "http",
    url: "https://mcp.example.com/rpc",
    headers: { Authorization: "Bearer x" },
  });
  assert.deepEqual(mcpConfigFromForm(form, t), {
    type: "http",
    url: "https://mcp.example.com/rpc",
    headers: { Authorization: "Bearer x" },
  });
  assert.throws(() => mcpConfigFromForm({ ...form, url: "not a url" }, t), /valid server URL/);
  assert.throws(() => mcpConfigFromForm({ ...form, url: "" }, t), /Server URL is required/);
});

test("requires a command and drops empty optional fields", () => {
  assert.throws(() => mcpConfigFromForm(emptyMcpForm(), t), /Command is required/);
  assert.deepEqual(mcpConfigFromForm({ ...emptyMcpForm(), commandLine: " run.sh  " }, t), {
    type: "stdio",
    command: "run.sh",
  });
  assert.throws(
    () =>
      mcpConfigFromForm(
        { ...emptyMcpForm(), commandLine: "run.sh", envRows: [{ id: 0, name: "", value: "x" }] },
        t,
      ),
    /needs a name/,
  );
});

test("tool exposure is stored only where it differs from the server default", () => {
  const config = { command: "run.sh", exposure: "deferred" as const };
  const hidden = withToolExposure(config, "delete", "hidden");
  assert.deepEqual(hidden, { ...config, toolExposure: { delete: "hidden" } });
  assert.deepEqual(withToolExposure(hidden, "delete", "deferred"), config);
  assert.deepEqual(withToolExposure({ command: "run.sh" }, "read", "direct"), {
    command: "run.sh",
  });
});

test("server exposure, enabled and roles drop back to their defaults", () => {
  const config = { command: "run.sh" };
  const cases: [unknown, unknown][] = [
    [withServerExposure(config, "deferred"), { ...config, exposure: "deferred" }],
    [withServerExposure({ ...config, exposure: "hidden" }, "direct"), config],
    [withEnabled(config, false), { ...config, enabled: false }],
    [withEnabled({ ...config, enabled: false }, true), config],
  ];
  for (const [actual, expected] of cases) assert.deepEqual(actual, expected);
  const noWorker = withRole(config, "worker", false);
  assert.deepEqual(noWorker, { ...config, roles: { worker: false } });
  assert.equal(roleEnabled(noWorker, "worker"), false);
  assert.equal(roleEnabled(noWorker, "router"), true);
  assert.deepEqual(withRole(noWorker, "worker", true), config);
});

test("a command line splits on spaces outside quotes and joins back the same way", () => {
  assert.deepEqual(splitCommandLine('npx -y "@scope/server" --root "C:/My Files" \'a "b"\''), [
    "npx",
    "-y",
    "@scope/server",
    "--root",
    "C:/My Files",
    'a "b"',
  ]);
  assert.deepEqual(splitCommandLine('serve --root="C:/My Files"'), ["serve", "--root=C:/My Files"]);
  assert.deepEqual(splitCommandLine("  C:\\tools\\server.exe   --flag  "), [
    "C:\\tools\\server.exe",
    "--flag",
  ]);
  const parts = ["C:/Program Files/nodejs/node.exe", "server.mjs", "", 'say "hi"'];
  assert.equal(
    joinCommandLine(parts),
    '"C:/Program Files/nodejs/node.exe" server.mjs "" \'say "hi"\'',
  );
  assert.deepEqual(splitCommandLine(joinCommandLine(parts)), parts);
});

test("pasted JSON from other MCP clients becomes servers keyed by name", () => {
  const claude = JSON.stringify({
    mcpServers: {
      github: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: { GITHUB_TOKEN: "x" },
        disabled: true,
        autoApprove: ["list_issues"],
      },
      linear: { serverUrl: "https://mcp.linear.app/mcp" },
    },
  });
  assert.deepEqual(parseMcpServersJson(claude, t), {
    github: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_TOKEN: "x" },
      enabled: false,
    },
    linear: { url: "https://mcp.linear.app/mcp" },
  });
  assert.throws(() => parseMcpServersJson("{", t), /Invalid JSON/);
  assert.throws(() => parseMcpServersJson('{"command":"npx"}', t), /No servers/);
});

test("a server name must be usable and new before it is saved", () => {
  assert.equal(mcpNameIssue("", []), "Server name is required.");
  assert.equal(mcpNameIssue("my server", []), "Use only letters, digits, hyphens and underscores.");
  assert.equal(
    mcpNameIssue("docs", ["docs"]),
    "This name is already used by another server. Choose another name.",
  );
  assert.equal(mcpNameIssue("docs-2", ["docs"]), undefined);
});
