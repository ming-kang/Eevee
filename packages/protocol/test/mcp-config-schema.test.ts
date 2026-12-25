import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWithSchema, validateWithSchema } from "../src/schemas/common.ts";
import {
  McpServerConfigSchema,
  McpServerEntryInputSchema,
  PutGlobalMcpConfigRequestSchema,
  PutMcpConfigRequestSchema,
  UpsertGlobalMcpServerRequestSchema,
  UpsertMcpServerRequestSchema,
} from "../src/schemas/mcp.ts";

const oauth = {
  clientId: "client-123",
  clientSecret: "secret-value",
  callbackPort: 14567,
  callbackUrl: "http://127.0.0.1:14567/callback",
  scope: "openid profile offline_access",
  clientName: "Eevee Test",
  clientRegistration: "dcr" as const,
  authServerMetadataUrl: "https://auth.example.test/.well-known/oauth-authorization-server",
};

test("MCP server schemas accept protocol and oauth and round-trip them", () => {
  const httpConfig = {
    type: "http" as const,
    url: "https://mcp.example.test/mcp",
    protocol: "2026-07-28" as const,
    timeout: 2.5,
    oauth,
    exposure: "deferred" as const,
    toolExposure: { search: "direct" as const },
    roles: { router: true, worker: false },
  };
  const stdioConfig = {
    command: "mcp-server",
    args: ["--stdio"],
    protocol: "auto" as const,
    exposure: "hidden" as const,
  };

  const parsedHttp = parseWithSchema(McpServerConfigSchema, httpConfig, "http MCP config");
  assert.deepEqual(parsedHttp, httpConfig);
  assert.deepEqual(JSON.parse(JSON.stringify(parsedHttp)), httpConfig);
  const parsedStdio = parseWithSchema(McpServerConfigSchema, stdioConfig, "stdio MCP config");
  assert.deepEqual(parsedStdio, stdioConfig);

  assert.equal(validateWithSchema(McpServerConfigSchema, httpConfig).ok, true);
  assert.equal(
    validateWithSchema(PutGlobalMcpConfigRequestSchema, { servers: { remote: httpConfig } }).ok,
    true,
  );
  assert.equal(
    validateWithSchema(UpsertGlobalMcpServerRequestSchema, { config: httpConfig }).ok,
    true,
  );
  assert.equal(
    validateWithSchema(PutMcpConfigRequestSchema, {
      servers: { local: stdioConfig, remote: httpConfig },
    }).ok,
    true,
  );
  assert.equal(validateWithSchema(UpsertMcpServerRequestSchema, { config: httpConfig }).ok, true);
});

test("MCP server schemas keep closed validation and non-empty command", () => {
  assert.equal(validateWithSchema(McpServerConfigSchema, { command: "" }).ok, false);
  assert.equal(
    validateWithSchema(McpServerConfigSchema, {
      url: "https://mcp.example.test/mcp",
      unknownField: true,
    }).ok,
    false,
  );
  assert.equal(
    validateWithSchema(McpServerConfigSchema, {
      url: "https://mcp.example.test/mcp",
      oauth: { ...oauth, unknownOAuthField: true },
    }).ok,
    false,
  );
  assert.equal(
    validateWithSchema(McpServerConfigSchema, {
      url: "https://mcp.example.test/mcp",
      protocol: "1999-01-01",
    }).ok,
    false,
  );
});

test("MCP entry schema accepts protocol overrides", () => {
  const override = { enabled: false, protocol: "auto" as const, roles: { worker: false } };
  assert.deepEqual(parseWithSchema(McpServerEntryInputSchema, override, "override"), override);
});
