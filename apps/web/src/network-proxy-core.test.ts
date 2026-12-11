import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidProxyUrl } from "@eevee/protocol";
import { normalizeProxyInput } from "./network-proxy-core.ts";

test("proxy input accepts bare host:port and keeps explicit schemes", () => {
  assert.equal(normalizeProxyInput(" 127.0.0.1:7890 "), "http://127.0.0.1:7890");
  assert.equal(normalizeProxyInput("https://proxy.example:443"), "https://proxy.example:443");
  assert.equal(normalizeProxyInput("  "), "");
  assert.equal(isValidProxyUrl(normalizeProxyInput("127.0.0.1:7890")), true);
  assert.equal(isValidProxyUrl(normalizeProxyInput("socks5://127.0.0.1:1080")), false);
  assert.equal(isValidProxyUrl("http://127.0.0.1:7890/path"), false);
  assert.equal(isValidProxyUrl("http://user:pass@127.0.0.1:7890/"), true);
});
