import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { type TestContext, test } from "node:test";
import { replaceCallbackPage } from "../src/sign-in-callback.ts";
import { withTestEngine } from "./helpers.ts";

const DONE = /授权完成[\s\S]*<p lang="en">Authorized/;
const RETRY = /登录没有完成[\s\S]*<p lang="en">Sign-in didn/;

async function serve(t: TestContext, listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const pageAt = async (url: string) => (await fetch(url)).text();

test("only the page the browser lands on after signing in is replaced", async (t) => {
  const origin = await serve(t, (request, response) => {
    const failed = request.url?.includes("error=");
    response.writeHead(failed ? 400 : 200, { "content-type": "text/html" }).end("original");
  });
  const other = await serve(t, (_request, response) => response.end("other"));
  const redirect = encodeURIComponent(`${origin}/callback`);

  const restore = replaceCallbackPage(`https://example.org/authorize?redirect_uri=${redirect}`);
  assert.match(await pageAt(`${origin}/callback?code=1`), DONE);
  assert.match(await pageAt(`${origin}/callback?error=denied`), RETRY);
  assert.equal(await pageAt(`${origin}/favicon.ico`), "original");
  assert.equal(await pageAt(`${other}/callback`), "other");
  restore();
  assert.equal(await pageAt(`${origin}/callback?code=1`), "original");
});

test("signing in to a provider lands on Eevee's page", async () => {
  await withTestEngine(
    async ({ client }) => {
      const { sessionId } = await client.startProviderLogin("anthropic", { type: "oauth" });
      let page: string | undefined;
      for await (const event of client.streamLoginSession("anthropic", sessionId, {
        signal: AbortSignal.timeout(10_000),
      })) {
        if (event.type === "prompt" && event.prompt.type === "select") {
          const [browser] = event.prompt.options;
          assert.ok(browser);
          await client.submitLoginInput("anthropic", sessionId, {
            promptId: event.prompt.promptId,
            value: browser.id,
          });
        }
        if (event.type === "auth" && event.event.type === "auth_url") {
          const callback = new URL(event.event.url).searchParams.get("redirect_uri");
          assert.ok(callback);
          page = await pageAt(`${callback}?state=someone-else&code=1`);
          await client.cancelLoginSession("anthropic", sessionId);
        }
      }
      assert.match(page ?? "", RETRY);
    },
    { faux: false, env: {} },
  );
});
