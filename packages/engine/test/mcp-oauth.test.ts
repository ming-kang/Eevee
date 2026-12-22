import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEeveeClient } from "@eevee/protocol/client";
import { startForegroundEngine } from "../src/index.ts";

test("MCP OAuth login uses PKCE, stores credentials privately, reconnects, and logs out", async () => {
  const home = await mkdtemp(join(tmpdir(), "eevee-mcp-oauth-test-"));
  const token = "fixture-access-token";
  let origin = "";
  let codeChallenge = "";
  let pkceVerified = false;
  let authenticated = false;
  const remote = createServer(async (req, res) => {
    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    };
    const body = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    };
    try {
      switch (req.url) {
        case "/.well-known/oauth-protected-resource/mcp":
          return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
        case "/.well-known/oauth-authorization-server":
          return json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            registration_endpoint: `${origin}/register`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        case "/register":
          return json({ ...JSON.parse(await body()), client_id: "fixture-client" }, 201);
        case "/token": {
          const form = new URLSearchParams(await body());
          const verifier = form.get("code_verifier") ?? "";
          pkceVerified =
            form.get("code") === "fixture-code" &&
            createHash("sha256").update(verifier).digest("base64url") === codeChallenge;
          if (!pkceVerified) return json({ error: "invalid_grant" }, 400);
          return json({ access_token: token, token_type: "Bearer", expires_in: 3600 });
        }
        case "/mcp": {
          if (req.headers.authorization !== `Bearer ${token}`) {
            res.setHeader(
              "WWW-Authenticate",
              `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            );
            return json({}, 401);
          }
          authenticated = true;
          if (req.method === "DELETE") return res.writeHead(204).end();
          if (req.method !== "POST") return res.writeHead(405).end();
          const message = JSON.parse(await body());
          if (message.method === "initialize") {
            return json({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: message.params.protocolVersion,
                capabilities: {},
                serverInfo: { name: "fixture", version: "1" },
              },
            });
          }
          return res.writeHead(202).end();
        }
        default:
          return res.writeHead(404).end();
      }
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve) => remote.listen(0, "127.0.0.1", resolve));
  const address = remote.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
  let foreground: Awaited<ReturnType<typeof startForegroundEngine>> | undefined;
  try {
    foreground = await startForegroundEngine({ dataDir: home, port: 0, userHomeDir: null });
    const client = createEeveeClient({ baseUrl: foreground.url });
    const mcp = client.mcp();
    const status = await mcp.upsertServer("secure", {
      config: { type: "http", url: `${origin}/mcp`, exposure: "deferred" },
    });
    assert.equal(status.status[0]?.status, "auth_required");
    assert.equal(status.status[0]?.signedIn, undefined);
    const { sessionId } = await mcp.startProviderLogin("secure", { type: "oauth" });
    let redirect: URL | undefined;
    let promptId: string | undefined;
    let completed = false;
    for await (const event of mcp.streamLoginSession("secure", sessionId, {
      signal: AbortSignal.timeout(10_000),
    })) {
      if (event.type === "auth" && event.event.type === "auth_url") {
        const auth = new URL(event.event.url);
        assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
        codeChallenge = auth.searchParams.get("code_challenge") ?? "";
        assert.ok(codeChallenge);
        redirect = new URL(auth.searchParams.get("redirect_uri") ?? "");
        redirect.searchParams.set("code", "fixture-code");
        redirect.searchParams.set("state", auth.searchParams.get("state") ?? "");
      }
      if (event.type === "prompt") promptId = event.prompt.promptId;
      if (redirect && promptId) {
        await mcp.submitLoginInput("secure", sessionId, { promptId, value: redirect.href });
        redirect = undefined;
        promptId = undefined;
      }
      if (event.type === "error") assert.fail(event.error.message);
      if (event.type === "complete") completed = true;
    }
    assert.equal(completed, true);
    assert.equal(pkceVerified, true);
    assert.equal(authenticated, true);
    const connected = (await mcp.getState()).status[0];
    assert.equal(connected?.status, "connected");
    assert.equal(connected?.signedIn, true);
    const directory = join(home, "mcp-oauth");
    const [file] = await readdir(directory);
    assert.ok(file);
    const path = join(directory, file);
    assert.equal(JSON.parse(await readFile(path, "utf8")).tokens.access_token, token);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    for (const value of [
      await mcp.getState(),
      await mcp.getLogs("secure"),
      await client.exportConfig({ includeSecrets: true }),
    ]) {
      assert.equal(JSON.stringify(value).includes(token), false);
    }
    await mcp.logoutProvider("secure");
    assert.deepEqual(await readdir(directory), []);
    const signedOut = (await mcp.getState()).status[0];
    assert.equal(signedOut?.status, "auth_required");
    assert.equal(signedOut?.signedIn, undefined);
  } finally {
    await foreground?.close();
    await new Promise<void>((resolve) => remote.close(() => resolve()));
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
