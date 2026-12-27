import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { AuthType, Models, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import type { LoginStreamEvent } from "@eevee/protocol/client";
import { createEeveeClient } from "@eevee/protocol/client";
import type { Engine } from "../src/engine.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { LoginSessionManager } from "../src/provider-login.ts";
import { waitFor, withTempDir, withTestEngine } from "./helpers.ts";

function oauthModels(login: (interaction: ProviderAuthInteraction) => Promise<void>): {
  models: Models;
  provider: object;
} {
  const provider = {
    id: "oauth-test",
    auth: { oauth: { login: async () => ({ type: "oauth" }) } },
  };
  const models = {
    getProvider: (id: string) => (id === "oauth-test" ? provider : undefined),
    login: async (
      _providerId: string,
      _type: AuthType,
      interaction: ProviderAuthInteraction,
      _options?: { agentName?: string },
    ) => {
      await login(interaction);
      return { type: "oauth" };
    },
  } as unknown as Models;
  return { models, provider };
}

async function loginServer(
  manager: LoginSessionManager,
  models: Models,
  onSignedIn?: () => Promise<void>,
) {
  const server = await startEngineHttpServer(
    {
      providers: {
        startLogin: (providerId: string, input: { type: AuthType }) =>
          manager.start(models, providerId, input.type, onSignedIn),
        subscribeLogin: (
          providerId: string,
          sessionId: string,
          onFrame: Parameters<LoginSessionManager["subscribe"]>[2],
        ) => manager.subscribe(providerId, sessionId, onFrame),
        submitLoginInput: (
          providerId: string,
          sessionId: string,
          input: Parameters<LoginSessionManager["submitInput"]>[2],
        ) => manager.submitInput(providerId, sessionId, input),
        cancelLogin: (providerId: string, sessionId: string) =>
          manager.cancel(providerId, sessionId),
      },
    } as unknown as Engine,
    { port: 0, webDistDir: false },
  );
  return {
    client: createEeveeClient({ baseUrl: server.url }),
    close: async () => {
      await server.close();
      await manager.close();
    },
  };
}

test("ChatGPT sign-in gets a stable device UUID per Eevee home, not per login", async (t) => {
  async function signIn(dir: string) {
    return withTestEngine(
      async ({ client, engine }) => {
        const oauth = engine.models().getProvider("openai")?.auth.oauth;
        assert.ok(oauth);
        let deviceId: string | undefined;
        const login: typeof oauth.login = async (_, options) => {
          assert.equal(options?.agentName, "eevee");
          deviceId = options.getDeviceId?.();
          assert.equal(options.getDeviceId?.(), deviceId);
          return {
            type: "oauth",
            access: "test-access",
            refresh: "test-refresh",
            expires: Date.now() + 3_600_000,
            clientId: "issued-client",
          };
        };
        t.mock.method(oauth, "login", login, { times: 1 });
        const revision = engine.store.revision;
        const { sessionId } = await client.startProviderLogin("openai", { type: "oauth" });
        for await (const event of client.streamLoginSession("openai", sessionId)) {
          assert.equal(event.type, "complete");
        }
        assert.ok(deviceId);
        assert.match(deviceId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
        assert.equal(engine.store.revision, revision);
        const exported = await client.exportConfig({ includeSecrets: true });
        assert.equal(JSON.stringify(exported).includes(deviceId), false);
        const saved = await engine.modelRuntime.credentials.read("openai");
        assert.equal(saved?.type, "oauth");
        assert.equal(saved.clientId, "issued-client");
        await client.logoutProvider("openai");
        return deviceId;
      },
      { dir, faux: false, env: {} },
    );
  }

  await withTempDir(async (dir) => {
    const first = await signIn(dir);
    assert.equal(await signIn(dir), first);
    assert.notEqual(await signIn(join(dir, "another")), first);
  });
});

test("models.login auth_url, prompt, and completion flow over the login WebSocket unchanged", async (t) => {
  const manager = new LoginSessionManager();
  const seenOptions: unknown[] = [];
  let interactionSignal: AbortSignal | undefined;
  let signedIn = 0;
  const { models } = oauthModels(async (interaction) => {
    interactionSignal = interaction.signal;
    interaction.notify({
      type: "auth_url",
      url: "https://example.test/authorize?client_id=abc",
      instructions: "Open the link",
    });
    const code = await interaction.prompt({ type: "text", message: "Paste code" });
    interaction.notify({ type: "progress", message: `Exchanging ${code}` });
  });
  const baseModels = models.login.bind(models);
  models.login = (async (
    providerId: string,
    type: AuthType,
    interaction: ProviderAuthInteraction,
    options?: { agentName?: string },
  ) => {
    seenOptions.push(options);
    return baseModels(providerId, type, interaction, options);
  }) as Models["login"];

  const { client, close } = await loginServer(manager, models, async () => {
    signedIn += 1;
  });
  t.after(close);

  const started = await client.startProviderLogin("oauth-test", { type: "oauth" });
  const events: LoginStreamEvent[] = [];
  for await (const event of client.streamLoginSession("oauth-test", started.sessionId)) {
    events.push(event);
    if (event.type === "prompt") {
      await client.submitLoginInput("oauth-test", started.sessionId, {
        promptId: event.prompt.promptId,
        value: "code-123",
      });
    }
  }

  assert.deepEqual(
    events.map((event) => event.type),
    ["auth", "prompt", "auth", "complete"],
  );
  assert.deepEqual(events[0], {
    type: "auth",
    event: {
      type: "auth_url",
      url: "https://example.test/authorize?client_id=abc",
      instructions: "Open the link",
    },
  });
  assert.deepEqual(events.at(-1), {
    type: "complete",
    complete: { providerId: "oauth-test", type: "oauth" },
  });
  assert.deepEqual(seenOptions, [{ agentName: "eevee" }]);
  assert.ok(interactionSignal instanceof AbortSignal);
  assert.equal(signedIn, 1);
});

test("device login preserves the verification page and Pi's prefilled link", async (t) => {
  const device = {
    type: "device_code",
    userCode: "ABC-123",
    verificationUri: "https://example.test/verify",
    verificationUriComplete: "https://example.test/verify?code=ABC-123",
  } as const;
  const { models } = oauthModels(async (interaction) => interaction.notify(device));
  const { client, close } = await loginServer(new LoginSessionManager(), models);
  t.after(close);

  const { sessionId } = await client.startProviderLogin("oauth-test", { type: "oauth" });
  const events: LoginStreamEvent[] = [];
  for await (const event of client.streamLoginSession("oauth-test", sessionId)) events.push(event);
  assert.deepEqual(events[0], { type: "auth", event: device });
});

test("Pi's own callback response is untouched and login failures keep their reason", async (t) => {
  const callbackServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><body>Pi callback body</body></html>");
  });
  await new Promise<void>((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));
  t.after(() => callbackServer.close());
  const address = callbackServer.address() as AddressInfo;
  const callbackUrl = `http://127.0.0.1:${address.port}/oauth/callback`;
  const redirect = encodeURIComponent(callbackUrl);
  const decoy = encodeURIComponent("http://127.0.0.1:1/decoy");

  const manager = new LoginSessionManager();
  const { models } = oauthModels(async (interaction) => {
    interaction.notify({
      type: "auth_url",
      url: `https://example.test/authorize?next=${decoy}&redirect_uri=${redirect}`,
    });
    await interaction.prompt({ type: "text", message: "Resume after callback" });
    throw new Error("State mismatch: callback state did not match");
  });
  const { client, close } = await loginServer(manager, models);
  t.after(close);

  const started = await client.startProviderLogin("oauth-test", { type: "oauth" });
  const events: LoginStreamEvent[] = [];
  let browserPage = "";
  for await (const event of client.streamLoginSession("oauth-test", started.sessionId)) {
    events.push(event);
    if (event.type === "auth" && event.event.type === "auth_url") {
      const response = await fetch(`${callbackUrl}?state=wrong&code=1`);
      browserPage = await response.text();
    }
    if (event.type === "prompt") {
      await waitFor(() => browserPage !== "", "callback page fetched");
      await client.submitLoginInput("oauth-test", started.sessionId, {
        promptId: event.prompt.promptId,
        value: "continue",
      });
    }
  }

  assert.equal(browserPage, "<html><body>Pi callback body</body></html>");
  assert.deepEqual(
    events.map((event) => event.type),
    ["auth", "prompt", "error"],
  );
  const last = events.at(-1);
  assert.ok(last?.type === "error");
  if (last?.type === "error") {
    assert.equal(last.error.code, "login_failed");
    assert.match(last.error.detail ?? "", /State mismatch: callback state did not match/);
  }
});
