import assert from "node:assert/strict";
import { test } from "node:test";
import { renderSignInPage } from "../src/sign-in-page.ts";

test("the sign-in page says in both languages whether to return or retry", () => {
  const done = renderSignInPage({ ok: true });
  assert.match(done, /授权完成，请回到 Eevee/);
  assert.match(done, /<p lang="en">Authorized\. Return to Eevee/);
  assert.doesNotMatch(done, /<pre>/);

  const failed = renderSignInPage({ ok: false, message: "Missing authorization code" });
  assert.match(failed, /登录没有完成，请回到 Eevee 重试/);
  assert.match(failed, /<pre>Missing authorization code<\/pre>/);
});

test("text from the authorization server is shown as text", () => {
  const page = renderSignInPage({
    ok: false,
    message: "Authorization failed.",
    details: `<script>alert("x")</script> & 'more'`,
  });
  assert.doesNotMatch(page, /<script/);
  assert.match(page, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;more&#39;/);
});
