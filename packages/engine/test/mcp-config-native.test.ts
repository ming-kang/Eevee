import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { REDACTED_SECRET } from "@eevee/protocol";
import { redactMcpServerMap, restoreMcpServerEntry } from "../src/config-redaction.ts";
import { Engine } from "../src/engine.ts";
import { getMcpServersRecord } from "../src/mcp-config.ts";
import { withTempDir } from "./helpers.ts";

function oauthClientSecret(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("oauth" in value)) return undefined;
  const oauth = value.oauth;
  if (typeof oauth !== "object" || oauth === null || !("clientSecret" in oauth)) {
    return undefined;
  }
  return oauth.clientSecret as string | undefined;
}

const literalSecret = "oauth-literal-super-secret";

const baseOauth = {
  clientId: "engine-oauth-client",
  clientSecret: literalSecret,
  callbackPort: 18765,
  scope: "openid offline_access",
  clientRegistration: "dcr" as const,
  authServerMetadataUrl: "https://auth.example.test/.well-known/oauth-authorization-server",
};

test("MCP redaction covers oauth.clientSecret and restores REDACTED_SECRET", () => {
  const entry = {
    type: "http" as const,
    url: "https://mcp.example.test/mcp",
    protocol: "2026-07-28" as const,
    oauth: { ...baseOauth },
  };
  const redacted = redactMcpServerMap({ s: entry }).s;
  assert.ok(redacted);
  assert.equal(redacted.oauth.clientSecret, REDACTED_SECRET);
  assert.equal(redacted.oauth.clientId, baseOauth.clientId);
  assert.equal(entry.oauth.clientSecret, literalSecret);
  assert.equal(JSON.stringify(redacted).includes(literalSecret), false);

  const restored = restoreMcpServerEntry(
    { ...entry, oauth: { ...baseOauth, scope: "openid", clientSecret: REDACTED_SECRET } },
    entry,
  );
  assert.equal(restored.oauth.clientSecret, literalSecret);
  assert.equal(restored.oauth.scope, "openid");

  const dropped = restoreMcpServerEntry(
    { ...entry, oauth: { ...baseOauth, clientSecret: REDACTED_SECRET } },
    undefined,
  );
  assert.equal("clientSecret" in dropped.oauth, false);

  const envRefValue = ["$", "{", "OAUTH_ENV", "}"].join("");
  const refs = redactMcpServerMap({
    envRef: { url: "https://a.example.test", oauth: { clientSecret: envRefValue } },
    cmdRef: { url: "https://b.example.test", oauth: { clientSecret: "!secret-cli" } },
  });
  assert.equal(refs.envRef?.oauth?.clientSecret, envRefValue);
  assert.equal(refs.cmdRef?.oauth?.clientSecret, "!secret-cli");
});

test("Engine MCP upsert/putConfig accepts protocol and oauth and preserves redacted clientSecret", async () => {
  await withTempDir(async (dir) => {
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const engine = await Engine.open({
      dataDir: join(dir, "home"),
      userHomeDir: null,
      createMcpTransport: () => {
        throw new Error("disabled servers must not open transports");
      },
    });
    try {
      const initial = await engine.mcp().upsertServer("nativeHttp", {
        config: {
          type: "http",
          url: "https://mcp.example.test/mcp",
          protocol: "2026-07-28",
          timeout: 4.5,
          enabled: false,
          oauth: { ...baseOauth },
        },
      });
      const publicServer = initial.servers.nativeHttp;
      assert.ok(publicServer && "oauth" in publicServer);
      assert.equal(publicServer.protocol, "2026-07-28");
      assert.equal(publicServer.timeout, 4.5);
      assert.equal(publicServer.oauth?.clientSecret, REDACTED_SECRET);
      assert.equal(publicServer.oauth?.clientId, baseOauth.clientId);
      assert.equal(JSON.stringify(initial).includes(literalSecret), false);
      assert.equal(oauthClientSecret(getMcpServersRecord(engine.store).nativeHttp), literalSecret);

      const reUpserted = await engine.mcp().upsertServer("nativeHttp", {
        config: {
          type: "http",
          url: "https://mcp.example.test/mcp",
          protocol: "auto",
          enabled: false,
          oauth: { ...baseOauth, scope: "openid email", clientSecret: REDACTED_SECRET },
        },
      });
      const reUpsertedServer = reUpserted.servers.nativeHttp;
      assert.ok(reUpsertedServer && "oauth" in reUpsertedServer);
      assert.equal(reUpsertedServer.protocol, "auto");
      assert.equal(reUpsertedServer.oauth?.clientSecret, REDACTED_SECRET);
      assert.equal(oauthClientSecret(getMcpServersRecord(engine.store).nativeHttp), literalSecret);
      const rawAfterUpsert = getMcpServersRecord(engine.store).nativeHttp;
      assert.ok(rawAfterUpsert && "oauth" in rawAfterUpsert);
      assert.equal(rawAfterUpsert.oauth?.scope, "openid email");

      await engine.mcp().putConfig({
        servers: {
          nativeHttp: {
            url: "https://mcp.example.test/mcp",
            protocol: "2026-07-28",
            enabled: false,
            oauth: { ...baseOauth, clientSecret: REDACTED_SECRET },
          },
        },
      });
      assert.equal(oauthClientSecret(getMcpServersRecord(engine.store).nativeHttp), literalSecret);

      const project = await engine.projects.create({ workspaces: [ws], title: "NativeMcp" });
      const projState = await engine.mcp(project.id).upsertServer("nativeHttp", {
        config: {
          type: "http",
          url: "https://mcp.example.test/mcp",
          protocol: "2026-07-28",
          enabled: false,
          oauth: { ...baseOauth, clientSecret: REDACTED_SECRET },
        },
      });
      const projEntry = projState.projectServers.nativeHttp;
      assert.ok(projEntry && "oauth" in projEntry);
      assert.equal(projEntry.oauth?.clientSecret, REDACTED_SECRET);
      assert.equal(JSON.stringify(projState).includes(literalSecret), false);
      assert.equal(
        oauthClientSecret(engine.store.getProjectMcpServers(project.id)?.nativeHttp),
        literalSecret,
      );

      await engine.mcp(project.id).upsertServer("nativeHttp", { config: { enabled: false } });
      assert.deepEqual(engine.store.getProjectMcpServers(project.id)?.nativeHttp, {
        enabled: false,
      });
    } finally {
      await engine.close();
    }
  });
});
