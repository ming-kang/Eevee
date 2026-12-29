import assert from "node:assert/strict";
import { test } from "node:test";
import type { StartLoginResponse } from "@eevee/protocol";
import type { LoginStreamEvent } from "@eevee/protocol/client";
import { loginText } from "./labels.ts";
import { type LoginApi, loginUrl, type Prompt, watchLogin } from "./session.ts";

test("sign-in accepts HTTPS and local callbacks, never executable or credential-bearing links", () => {
  assert.equal(loginUrl("https://example.com/auth?q=a%2Bb")?.search, "?q=a%2Bb");
  assert.equal(loginUrl("http://127.0.0.1:8080/login")?.hostname, "127.0.0.1");
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,",
    "//example.org",
    "http://localhost.invalid/",
    "https://me@example.org",
    "https://",
  ]) {
    assert.equal(loginUrl(url), undefined);
  }
});

test("the full redirect URL is distinct from a manual code prompt", () => {
  assert.equal(
    loginText("Complete login in your browser, or paste the final redirect URL here:", "zh-CN"),
    "或粘贴跳转后的完整网址",
  );
  assert.equal(loginText("Paste the code shown", "zh-CN"), "粘贴登录后显示的代码");
  assert.equal(loginText("Open your app", "zh-CN"), "Open your app");
  assert.equal(loginText("Paste the code shown", "en"), "Paste the code shown");
});

const session: StartLoginResponse = { sessionId: "s1", providerId: "docs", type: "oauth" };
function fixture(streamLoginSession: LoginApi["streamLoginSession"]) {
  const controller = new AbortController();
  const calls: string[] = [];
  const api: LoginApi = {
    async startProviderLogin() {
      return session;
    },
    streamLoginSession,
    async submitLoginInput(id, sessionId, { promptId }) {
      calls.push(`submit:${id}:${sessionId}:${promptId}`);
      return { ok: true };
    },
    async cancelLoginSession(id, sessionId) {
      calls.push(`cancel:${id}:${sessionId}`);
      return { ok: true };
    },
  };
  const options = {
    api,
    id: session.providerId,
    type: session.type,
    signal: controller.signal,
    auth: () => calls.push("auth"),
    ask: (step: Prompt) => {
      void step.submit("answer");
    },
    cancelFailed: (error: unknown) => {
      throw error;
    },
  };
  return { options, controller, calls };
}

test("closing during session creation cancels the late session without opening its stream", async () => {
  const { calls, options, controller } = fixture(async function* () {
    yield { type: "auth", event: { type: "progress", message: "unexpected" } };
  });
  const created = Promise.withResolvers<StartLoginResponse>();
  options.api.startProviderLogin = () => created.promise;
  const pending = watchLogin(options);
  await Promise.resolve();
  controller.abort();
  created.resolve(session);
  assert.equal(await pending, false);
  assert.deepEqual(calls, ["cancel:docs:s1"]);
});

test("prompt submission is bound to the login that received it; completion doesn't send cancel", async () => {
  const { calls, options } = fixture(async function* (): AsyncGenerator<LoginStreamEvent> {
    yield {
      type: "auth",
      event: { type: "device_code", verificationUri: "https://example.com", userCode: "test" },
    };
    yield { type: "prompt", prompt: { type: "manual_code", promptId: "p1", message: "Code" } };
    yield { type: "complete", complete: { type: "oauth", providerId: "docs" } };
  });
  assert.equal(await watchLogin(options), true);
  assert.deepEqual(calls, ["auth", "submit:docs:s1:p1"]);
});

test("an interrupted sign-in is released; terminal failures retain their reason", async () => {
  const interrupted = fixture(async function* () {
    yield { type: "auth", event: { type: "progress", message: "continue" } };
  });
  assert.equal(await watchLogin(interrupted.options), false);
  assert.deepEqual(interrupted.calls, ["auth", "cancel:docs:s1"]);
  const problem = { code: "login_failed", message: "Failed", detail: "Service unavailable" };
  const failed = fixture(async function* () {
    yield { type: "error", error: problem };
  });
  await assert.rejects(watchLogin(failed.options), problem);
  assert.deepEqual(failed.calls, []);
});
