import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { NetworkProxy } from "@eevee/protocol";
import { bindProcessNetworkProxy } from "../src/network-proxy.ts";

test("process network proxy routes fetch and child env through the proxy, then restores both", async () => {
  const requests: string[] = [];
  const proxyServer = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.end("via-proxy");
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
  const env: NodeJS.ProcessEnv = { http_proxy: "http://terminal.invalid:1", PATH: "bin" };
  let configured: NetworkProxy | undefined = { url: proxyUrl, noProxy: "corp.example" };
  const binding = bindProcessNetworkProxy(() => configured, env);
  try {
    const response = await fetch("http://upstream.invalid/v1/models");
    assert.equal(await response.text(), "via-proxy");
    assert.deepEqual(requests, ["http://upstream.invalid/v1/models"]);
    const noProxy = "localhost,127.0.0.1,::1,corp.example";
    assert.deepEqual(env, {
      PATH: "bin",
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: noProxy,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      no_proxy: noProxy,
    });
    assert.equal(binding.environment().HTTPS_PROXY, proxyUrl);

    configured = undefined;
    binding.refresh();
    assert.deepEqual(env, { http_proxy: "http://terminal.invalid:1", PATH: "bin" });
    assert.deepEqual(binding.environment(), {});
    await fetch("http://upstream.invalid/v1/models", { signal: AbortSignal.timeout(5_000) }).catch(
      () => undefined,
    );
    assert.equal(requests.length, 1);
  } finally {
    binding.dispose();
    proxyServer.close();
  }
});
