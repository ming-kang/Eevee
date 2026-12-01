import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EeveeClient } from "@eevee/protocol/client";
import { EngineStore, startForegroundEngine } from "../src/index.ts";
import {
  isSameOriginRequest,
  WEB_SESSION_COOKIE,
  WEB_SESSION_TTL_MS,
  WEB_TICKET_TTL_MS,
  WebAuthManager,
} from "../src/web-auth.ts";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-web-auth-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test("WebAuthManager enforces one-time ticket redemption, expiry, and session revocation", () => {
  const auth = new WebAuthManager();
  const t0 = 1_700_000_000_000;
  const issued = auth.issueTicket(t0);
  assert.equal(issued.expiresAt, t0 + WEB_TICKET_TTL_MS);

  assert.equal(auth.redeemTicket(issued.ticket, t0 + 1_000), true);
  assert.equal(auth.redeemTicket(issued.ticket, t0 + 1_000), false);

  const expired = auth.issueTicket(t0);
  assert.equal(auth.redeemTicket(expired.ticket, t0 + WEB_TICKET_TTL_MS + 1), false);

  const session = auth.createSession(t0);
  const cookieHeader = `${WEB_SESSION_COOKIE}=${session.sessionId}`;
  assert.equal(auth.verifyCookieHeader(cookieHeader, t0 + 10_000), session.sessionId);
  auth.revokeCookieHeader(cookieHeader);
  assert.equal(auth.verifyCookieHeader(cookieHeader, t0 + 10_000), undefined);
});

test("HTTP server supports web ticket login, HttpOnly cookie auth, CSRF protection, and static SPA hosting", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const webDist = join(dir, "web-dist");
    const workspace = join(dir, "ws");
    await mkdir(join(webDist, "assets"), { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(
      join(webDist, "index.html"),
      "<!doctype html><html><body>EEVEE_SPA</body></html>",
    );
    await writeFile(join(webDist, "assets", "app.js"), "console.log('ok');\n");
    await writeFile(join(dir, "secret.txt"), "TOP_SECRET");

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      webDistDir: webDist,
      recoverProjects: false,
    });

    try {
      const indexRes = await fetch(`${foreground.url}/`);
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
      assert.match(await indexRes.text(), /EEVEE_SPA/);

      const assetRes = await fetch(`${foreground.url}/assets/app.js`);
      assert.equal(assetRes.status, 200);
      assert.match(assetRes.headers.get("cache-control") ?? "", /immutable/);

      const spaRes = await fetch(`${foreground.url}/projects/demo/workers/w1`, {
        headers: { Accept: "text/html" },
      });
      assert.equal(spaRes.status, 200);
      assert.match(await spaRes.text(), /EEVEE_SPA/);

      const spaProjectRes = await fetch(`${foreground.url}/projects/demo`, {
        headers: { Accept: "text/html" },
      });
      assert.equal(spaProjectRes.status, 200);
      assert.match(await spaProjectRes.text(), /EEVEE_SPA/);

      const traversalRes = await fetch(`${foreground.url}/%2e%2e/secret.txt`);
      assert.equal(traversalRes.status, 401);

      const bearerClient = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const api404Res = await fetch(`${foreground.url}/api/nonexistent-api`, {
        headers: { Authorization: `Bearer ${foreground.token}`, Accept: "application/json" },
      });
      assert.equal(api404Res.status, 404);

      const anonSession = await (await fetch(`${foreground.url}/api/auth/session`)).json();
      assert.deepEqual(anonSession, { authenticated: false });

      const crossOriginLogin = await fetch(`${foreground.url}/api/auth/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://evil.example",
        },
        body: JSON.stringify({ token: foreground.token }),
      });
      assert.equal(crossOriginLogin.status, 403);

      const { ticket } = await bearerClient.createWebTicket();
      const loginRes = await fetch(`${foreground.url}/api/auth/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: foreground.url,
        },
        body: JSON.stringify({ ticket }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get("set-cookie") ?? "";
      assert.match(setCookie, /eevee_session=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);
      const cookiePair = setCookie.split(";")[0] ?? "";

      const replayRes = await fetch(`${foreground.url}/api/auth/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: foreground.url },
        body: JSON.stringify({ ticket }),
      });
      assert.equal(replayRes.status, 401);

      const authedSession = await (
        await fetch(`${foreground.url}/api/auth/session`, { headers: { Cookie: cookiePair } })
      ).json();
      assert.deepEqual(authedSession, { authenticated: true });

      const cookieGet = await fetch(`${foreground.url}/api/projects`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(cookieGet.status, 200);

      const csrfPost = await fetch(`${foreground.url}/api/projects`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookiePair,
          Origin: "http://evil.example",
        },
        body: JSON.stringify({ workspaces: [workspace], title: "CSRF" }),
      });
      assert.equal(csrfPost.status, 403);

      const validPost = await fetch(`${foreground.url}/api/projects`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookiePair,
          Origin: foreground.url,
        },
        body: JSON.stringify({ workspaces: [workspace], title: "CookieProject" }),
      });
      assert.equal(validPost.status, 201);

      const sameSitePost = await fetch(`${foreground.url}/api/projects`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookiePair,
          Origin: foreground.url,
          "Sec-Fetch-Site": "same-site",
        },
        body: JSON.stringify({ workspaces: [workspace], title: "SameSiteRejected" }),
      });
      assert.equal(sameSitePost.status, 403);

      const logoutRes = await fetch(`${foreground.url}/api/auth/logout`, {
        method: "POST",
        headers: { Cookie: cookiePair, Origin: foreground.url },
      });
      assert.equal(logoutRes.status, 200);

      const afterLogout = await fetch(`${foreground.url}/api/projects`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(afterLogout.status, 401);
    } finally {
      await foreground.close();
    }
  });
});

test("isSameOriginRequest rejects sec-fetch-site same-site/cross-site while allowing same-origin and none", () => {
  const reqWith = (headers: Record<string, string | string[] | undefined>) =>
    ({ headers }) as unknown as IncomingMessage;

  assert.equal(
    isSameOriginRequest(
      reqWith({ "sec-fetch-site": "same-site", origin: "http://127.0.0.1:4173" }),
      4173,
    ),
    false,
  );
  assert.equal(
    isSameOriginRequest(
      reqWith({ "sec-fetch-site": "cross-site", origin: "http://127.0.0.1:4173" }),
      4173,
    ),
    false,
  );
  assert.equal(
    isSameOriginRequest(
      reqWith({ "sec-fetch-site": "same-origin", origin: "http://evil.example" }),
      4173,
    ),
    false,
  );
  assert.equal(
    isSameOriginRequest(
      reqWith({ "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:4173" }),
      4173,
    ),
    true,
  );
  assert.equal(isSameOriginRequest(reqWith({ "sec-fetch-site": "same-origin" }), 4173), true);
  assert.equal(
    isSameOriginRequest(
      reqWith({ "sec-fetch-site": "none", origin: "http://localhost:4173" }),
      4173,
    ),
    true,
  );
  assert.equal(isSameOriginRequest(reqWith({ "sec-fetch-site": "none" }), 4173), true);
});

test("WebAuthManager persists sessions in EngineStore across restarts, persists revoke, and prunes expired", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "engine.sqlite");
    const t0 = 1_800_000_000_000;

    const store1 = EngineStore.open(dbPath);
    let cookie1: string;
    let cookie2: string;
    try {
      const auth1 = new WebAuthManager(store1, t0);
      const s1 = auth1.createSession(t0);
      const s2 = auth1.createSession(t0 + 1_000);
      cookie1 = `${WEB_SESSION_COOKIE}=${s1.sessionId}`;
      cookie2 = `${WEB_SESSION_COOKIE}=${s2.sessionId}`;

      assert.equal(auth1.verifyCookieHeader(cookie1, t0 + 10_000), s1.sessionId);
      assert.equal(store1.listWebSessions(t0 + 10_000).length, 2);
      const ordered = store1.listWebSessions(t0 + 10_000);
      assert.ok((ordered[0]?.updatedAt ?? 0) < (ordered[1]?.updatedAt ?? 0));
    } finally {
      store1.close();
    }

    const store2 = EngineStore.open(dbPath);
    try {
      const auth2 = new WebAuthManager(store2, t0 + 20_000);
      assert.ok(auth2.verifyCookieHeader(cookie1, t0 + 20_000) !== undefined);
      assert.ok(auth2.verifyCookieHeader(cookie2, t0 + 20_000) !== undefined);

      auth2.revokeCookieHeader(cookie2);
      assert.equal(auth2.verifyCookieHeader(cookie2, t0 + 21_000), undefined);
      assert.equal(store2.listWebSessions(t0 + 21_000).length, 1);

      store2.upsertWebSession("expired-hash", t0 + 5_000, t0);
      store2.upsertWebSession("extra-1", t0 + WEB_SESSION_TTL_MS + 100_000, t0 + 30_000);
      store2.upsertWebSession("extra-2", t0 + WEB_SESSION_TTL_MS + 100_000, t0 + 40_000);
      store2.pruneWebSessions(t0 + 50_000, 2);
      const remaining = store2.listWebSessions(t0 + 50_000);
      assert.equal(remaining.length, 2);
      assert.deepEqual(
        remaining.map((r) => r.tokenHash),
        ["extra-1", "extra-2"],
      );
    } finally {
      store2.close();
    }

    const store3 = EngineStore.open(dbPath);
    try {
      const auth3 = new WebAuthManager(store3, t0 + 60_000);
      assert.equal(auth3.verifyCookieHeader(cookie2, t0 + 60_000), undefined);
      const authExpired = new WebAuthManager(store3, t0 + WEB_SESSION_TTL_MS + 200_000);
      assert.equal(
        authExpired.verifyCookieHeader(cookie1, t0 + WEB_SESSION_TTL_MS + 200_000),
        undefined,
      );
      assert.equal(store3.listWebSessions(t0 + WEB_SESSION_TTL_MS + 200_000).length, 0);
    } finally {
      store3.close();
    }
  });
});

test("HTTP web session cookie survives server restart and stays revoked after logout + restart", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    let cookiePair = "";

    const server1 = await startForegroundEngine({
      dataDir: home,
      port: 0,
      webDistDir: false,
      recoverProjects: false,
    });
    try {
      const client1 = new EeveeClient({ baseUrl: server1.url, token: server1.token });
      const { ticket } = await client1.createWebTicket();
      const loginRes = await fetch(`${server1.url}/api/auth/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: server1.url },
        body: JSON.stringify({ ticket }),
      });
      assert.equal(loginRes.status, 200);
      cookiePair = (loginRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      assert.ok(cookiePair.startsWith(`${WEB_SESSION_COOKIE}=`));
    } finally {
      await server1.close();
    }

    const server2 = await startForegroundEngine({
      dataDir: home,
      port: 0,
      webDistDir: false,
      recoverProjects: false,
    });
    try {
      const sessionRes = await fetch(`${server2.url}/api/auth/session`, {
        headers: { Cookie: cookiePair },
      });
      assert.deepEqual(await sessionRes.json(), { authenticated: true });

      const projectsRes = await fetch(`${server2.url}/api/projects`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(projectsRes.status, 200);

      const logoutRes = await fetch(`${server2.url}/api/auth/logout`, {
        method: "POST",
        headers: { Cookie: cookiePair, Origin: server2.url },
      });
      assert.equal(logoutRes.status, 200);
    } finally {
      await server2.close();
    }

    const server3 = await startForegroundEngine({
      dataDir: home,
      port: 0,
      webDistDir: false,
      recoverProjects: false,
    });
    try {
      const afterRestart = await fetch(`${server3.url}/api/projects`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(afterRestart.status, 401);
    } finally {
      await server3.close();
    }
  });
});
