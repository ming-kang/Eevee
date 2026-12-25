import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { JsonRpcMessage, McpTransport } from "@earendil-works/pi-mcp";
import { McpSignInCancelledError } from "@earendil-works/pi-mcp/oauth";
import type { McpServerConfig } from "../src/config.ts";
import { validateMcpServerEntry } from "../src/config.ts";
import { McpServerConnection } from "../src/connection.ts";
import { McpServerLog } from "../src/log.ts";
import { McpOAuth, toOAuthSettings } from "../src/oauth.ts";
import { type HttpTransportSpec, resolveTransportSpec } from "../src/transport-spec.ts";

function envRef(name: string): string {
  return ["$", "{", name, "}"].join("");
}

function httpSpec(
  config: Record<string, unknown>,
  env: Record<string, string> = {},
): HttpTransportSpec {
  const validated = validateMcpServerEntry("native", config);
  if (typeof validated === "string") assert.fail(validated);
  const spec = resolveTransportSpec(
    { name: "native", config: validated as McpServerConfig },
    { scope: "test", cwd: process.cwd(), env },
  );
  assert.equal(spec.transport, "http");
  return spec as HttpTransportSpec;
}

function connectionFor(
  spec: HttpTransportSpec,
  defaultTimeoutMs: number,
  createTransport: () => McpTransport,
): McpServerConnection {
  return new McpServerConnection({
    spec,
    clientInfo: { name: "test", version: "1.0.0" },
    defaultTimeoutMs,
    readyTimeoutMs: 5_000,
    transientRetryDelayMs: 1,
    log: new McpServerLog(),
    createTransport,
    onStateChange: () => undefined,
  });
}

function fakeProtocolTransport(): McpTransport {
  const listeners = new Set<(message: JsonRpcMessage) => void>();
  const closeListeners = new Set<() => void>();
  return {
    start: async () => undefined,
    close: async () => {
      for (const listener of closeListeners) listener();
    },
    send: async (message) => {
      if (!("method" in message)) return;
      const id = "id" in message ? message.id : undefined;
      const result =
        message.method === "server/discover"
          ? { supportedVersions: ["2026-07-28"], capabilities: {} }
          : message.method === "initialize"
            ? {
                protocolVersion: "2025-11-25",
                capabilities: {},
                serverInfo: { name: "fake", version: "1" },
              }
            : undefined;
      if (result === undefined) return;
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({ jsonrpc: "2.0", id, result } as JsonRpcMessage);
        }
      });
    },
    onMessage: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onError: () => () => undefined,
    onClose: (listener) => {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
  };
}

test("McpServerConnection passes protocol and converts timeout seconds to requestTimeoutMs", async () => {
  const statelessSpec = httpSpec({
    url: "http://127.0.0.1:1/mcp",
    protocol: "2026-07-28",
    timeout: 2.5,
  });
  const statelessConn = connectionFor(statelessSpec, 30_000, () => fakeProtocolTransport());
  try {
    const client = await statelessConn.ensureReady(5_000);
    assert.equal(client.options.protocol, "2026-07-28");
    assert.equal(client.options.requestTimeoutMs, 2_500);
    assert.equal(client.protocolVersion, "2026-07-28");
  } finally {
    await statelessConn.close();
  }

  const explicitAutoConn = connectionFor(
    httpSpec({ url: "http://127.0.0.1:1/mcp", protocol: "auto", timeout: 1.25 }),
    12_345,
    () => fakeProtocolTransport(),
  );
  try {
    const client = await explicitAutoConn.ensureReady(5_000);
    assert.equal(client.options.protocol, "auto");
    assert.equal(client.options.requestTimeoutMs, 1_250);
  } finally {
    await explicitAutoConn.close();
  }

  const defaultTimeoutConn = connectionFor(
    httpSpec({ url: "http://127.0.0.1:1/mcp" }),
    12_345,
    () => fakeProtocolTransport(),
  );
  try {
    const client = await defaultTimeoutConn.ensureReady(5_000);
    assert.equal(client.options.protocol, undefined);
    assert.equal(client.options.requestTimeoutMs, 12_345);
  } finally {
    await defaultTimeoutConn.close();
  }
});

test("toOAuthSettings resolves clientSecret references and maps settings fields", () => {
  assert.deepEqual(toOAuthSettings(undefined, {}), { clientName: "Eevee" });
  const settings = toOAuthSettings(
    {
      clientId: "cid",
      clientSecret: envRef("OAUTH_SECRET"),
      callbackPort: 18080,
      callbackUrl: "http://localhost:18080/cb",
      scope: "read write",
      clientRegistration: "dcr",
      authServerMetadataUrl: "https://auth.example.test/meta",
    },
    { OAUTH_SECRET: "resolved-secret" },
  );
  assert.deepEqual(settings, {
    clientName: "Eevee",
    clientId: "cid",
    clientSecret: "resolved-secret",
    callbackPort: 18080,
    callbackUrl: "http://localhost:18080/cb",
    scope: "read write",
    clientRegistration: "dcr",
    authServerMetadataUrl: new URL("https://auth.example.test/meta"),
  });
  assert.ok(settings.authServerMetadataUrl instanceof URL);

  const customName = toOAuthSettings({ clientName: "Custom Client" }, {});
  assert.equal(customName.clientName, "Custom Client");

  const fromCommand = toOAuthSettings(
    { clientSecret: "!node -e \"process.stdout.write('cmd-secret')\"" },
    {},
  );
  assert.equal(fromCommand.clientSecret, "cmd-secret");

  assert.throws(() =>
    toOAuthSettings({ clientSecret: envRef("MISSING_OAUTH_ENV") }, { OTHER: "x" }),
  );
});

test("resolveTransportSpec includes oauth.clientSecret env refs in spec.env without plaintext key", () => {
  const secret = "super-sensitive-env-secret";
  const spec = httpSpec(
    {
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: envRef("HEADER_TOKEN") },
      oauth: { clientSecret: envRef("OAUTH_SECRET") },
    },
    { OAUTH_SECRET: secret, HEADER_TOKEN: "header-value", UNRELATED: "nope" },
  );
  assert.equal(spec.env.OAUTH_SECRET, secret);
  assert.equal(spec.env.HEADER_TOKEN, "header-value");
  assert.equal("UNRELATED" in spec.env, false);
  assert.equal(spec.key.includes(secret), false);

  const rotated = httpSpec(
    {
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: envRef("HEADER_TOKEN") },
      oauth: { clientSecret: envRef("OAUTH_SECRET") },
    },
    { OAUTH_SECRET: "different-secret", HEADER_TOKEN: "header-value" },
  );
  assert.notEqual(spec.key, rotated.key);
});

test("McpOAuth signIn applies callback, clientId, scope and metadata URL settings", async () => {
  const home = await mkdtemp(join(tmpdir(), "eevee-mcp-oauth-settings-"));
  let origin = "";
  const server = createServer((req, res) => {
    if (req.url === "/custom-auth-metadata") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;

  const portProbe = createServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const probeAddress = portProbe.address();
  assert.ok(probeAddress && typeof probeAddress !== "string");
  const callbackPort = probeAddress.port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));

  const spec = httpSpec(
    {
      url: `${origin}/mcp`,
      oauth: {
        clientId: "pre-registered-client",
        clientSecret: envRef("SIGNIN_SECRET"),
        callbackPort,
        callbackUrl: `http://127.0.0.1:${callbackPort}/custom-callback`,
        scope: "openid profile custom-scope",
        clientName: "Configured Client",
        authServerMetadataUrl: `${origin}/custom-auth-metadata`,
      },
    },
    { SIGNIN_SECRET: "resolved-signin-secret" },
  );

  const oauth = new McpOAuth(home);
  const abort = new AbortController();
  let openedUrl: URL | undefined;
  try {
    await assert.rejects(
      oauth.signIn(spec, {
        signal: abort.signal,
        open: (url) => {
          openedUrl = new URL(url);
          setTimeout(() => abort.abort(), 10);
        },
        prompt: (signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("prompt aborted")), {
              once: true,
            });
          }),
      }),
      McpSignInCancelledError,
    );
    assert.ok(openedUrl);
    const authUrl = openedUrl as URL;
    assert.equal(authUrl.origin, origin);
    assert.equal(authUrl.pathname, "/authorize");
    assert.equal(authUrl.searchParams.get("client_id"), "pre-registered-client");
    assert.equal(authUrl.searchParams.get("scope"), "openid profile custom-scope");
    assert.equal(
      authUrl.searchParams.get("redirect_uri"),
      `http://127.0.0.1:${callbackPort}/custom-callback`,
    );
  } finally {
    abort.abort();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});
