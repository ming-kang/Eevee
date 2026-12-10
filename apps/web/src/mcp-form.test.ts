import assert from "node:assert/strict";
import { test } from "node:test";
import { translate } from "./i18n-core.ts";
import { emptyMcpForm, mcpConfigFromForm, mcpFormFromConfig } from "./mcp-form.ts";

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
  assert.equal(form.transport, "stdio");
  assert.equal(form.argsText, "-y\nserver");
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
  assert.equal(form.transport, "http");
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
  assert.deepEqual(mcpConfigFromForm({ ...emptyMcpForm(), command: "run.sh", argsText: "\n" }, t), {
    type: "stdio",
    command: "run.sh",
  });
  assert.throws(
    () =>
      mcpConfigFromForm(
        { ...emptyMcpForm(), command: "run.sh", envRows: [{ id: 0, name: "", value: "x" }] },
        t,
      ),
    /needs a name/,
  );
});
