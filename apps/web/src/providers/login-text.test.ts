import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { type Translate, translate } from "../i18n-core.ts";
import { configuredProviders } from "../provider-form.ts";
import { filterSelectOptions } from "../select-core.ts";
import { loginText, providerOptions } from "./login-text.ts";

const PI_LOGINS = new URL(
  "../../../../node_modules/@earendil-works/pi-ai/dist/auth/oauth/",
  import.meta.url,
);
const TEXT =
  /^\s*(?!.*status: ).*(?:message|instructions|label|loginLabel): (?:"([^"]+)"|`([^`]+)`)/gm;

const shownTexts = (source: string) =>
  [...source.matchAll(TEXT)]
    .map(([, plain, template]) => (plain ?? template ?? "").replace(/\$\{[^}]+\}/g, "X"))
    .filter((text) => !/ failed |^Invalid /.test(text));

test("every sign-in message from the installed Pi reads in Chinese", () => {
  const texts = readdirSync(PI_LOGINS)
    .filter((name) => name.endsWith(".js"))
    .flatMap((name) => shownTexts(readFileSync(new URL(name, PI_LOGINS), "utf8")));
  assert.ok(texts.length > 20, `found only ${texts.length} messages`);
  const untranslated = texts.filter(
    (text) => !/[\u4e00-\u9fff]/.test(loginText(text, (key) => translate("zh-CN", key))),
  );
  assert.deepEqual([...new Set(untranslated)], []);
});

test("ChatGPT sign-in asks for the full redirect URL, unlike legacy Codex", () => {
  const zh: Translate = (key, params) => translate("zh-CN", key, params);
  assert.equal(loginText("Sign in with ChatGPT", zh), "使用 ChatGPT 登录");
  assert.equal(
    loginText("Complete login in your browser, or paste the final redirect URL here:", zh),
    "或粘贴跳转后的完整网址",
  );
  assert.equal(
    loginText(
      "Complete login in your browser, or paste the authorization code / redirect URL here:",
      zh,
    ),
    "或粘贴代码或跳转后的网址",
  );
});

test("provider search finds ChatGPT under OpenAI and leaves Codex available as legacy", () => {
  const providers = [
    { id: "openai-codex", name: "OpenAI Codex", authMethods: { oauth: true } },
    {
      id: "openai",
      name: "OpenAI",
      authMethods: { oauth: true, oauthLabel: "Sign in with ChatGPT" },
    },
    { id: "x", name: "X", authMethods: { oauth: false } },
    { id: "radius", name: "Radius", authMethods: { oauth: true } },
  ].map((item) => ({
    ...item,
    configured: false,
    authMethods: { apiKey: true, apiKeyLogin: true, ...item.authMethods },
  }));
  const options = providerOptions(providers, (key, params) => translate("zh-CN", key, params));
  assert.deepEqual(filterSelectOptions(options, "ChatGPT"), [
    { value: "openai", label: "OpenAI", hint: "使用 ChatGPT 登录" },
  ]);
  assert.equal(options.at(-1)?.label, "OpenAI Codex（旧版）");
  assert.equal(options.find(({ value }) => value === "radius")?.hint, "登录 Radius");
  assert.equal(options.find(({ value }) => value === "x")?.hint, undefined);
  const en = providerOptions(providers, (key, params) => translate("en", key, params));
  assert.equal(en[0]?.hint, "Sign in with ChatGPT");
  assert.equal(en.at(-1)?.label, "OpenAI Codex (Legacy)");
  const connected = providers.map((provider) => ({ ...provider, configured: true, modelCount: 1 }));
  assert.deepEqual(
    configuredProviders(connected, "chatgpt").map(({ id }) => id),
    ["openai"],
  );
});

test("an unknown sign-in message is shown as it is", () => {
  assert.equal(
    loginText("Scan the QR code", (key) => translate("zh-CN", key)),
    "Scan the QR code",
  );
});
