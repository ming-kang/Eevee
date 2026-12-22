import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { translate } from "../i18n-core.ts";
import { loginText } from "./login-text.ts";

const PI_LOGINS = new URL(
  "../../../../node_modules/@earendil-works/pi-ai/dist/auth/oauth/",
  import.meta.url,
);
const TEXT = /^\s*(?!.*status: ).*(?:message|instructions|label): (?:"([^"]+)"|`([^`]+)`)/gm;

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

test("an unknown sign-in message is shown as it is", () => {
  assert.equal(
    loginText("Scan the QR code", (key) => translate("zh-CN", key)),
    "Scan the QR code",
  );
});
