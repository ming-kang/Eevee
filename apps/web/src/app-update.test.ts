import assert from "node:assert/strict";
import { test } from "node:test";
import { appUpdate, checkForUpdate, dismissAppUpdate, watchAppUpdate } from "./app-update.ts";

const entry = "/assets/index-old12345.js";
const pageWith = (src: string) => `<script type="module" crossorigin src="${src}"></script>`;

test("a page asks to be reloaded once the Engine serves a different build", async (t) => {
  let serve = async () => new Response(pageWith(entry));
  t.mock.method(globalThis, "fetch", () => serve());
  let notified = 0;
  t.after(watchAppUpdate(() => notified++));

  await checkForUpdate(entry);
  assert.equal(appUpdate(), "none");

  serve = async () => new Response("starting", { status: 503 });
  await checkForUpdate(entry);
  serve = () => Promise.reject(new TypeError("offline"));
  await checkForUpdate(entry);
  assert.equal(appUpdate(), "none");

  serve = async () => new Response(pageWith("/assets/index-new12345.js"));
  await checkForUpdate(entry);
  assert.equal(appUpdate(), "available");
  assert.equal(notified, 1);

  dismissAppUpdate();
  await checkForUpdate(entry);
  assert.equal(appUpdate(), "dismissed");
});
