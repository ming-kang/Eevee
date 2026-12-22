import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchLatestVersion } from "../src/release.ts";
import { checkForUpdate } from "../src/update-check.ts";

test("checking for updates compares versions and reports a registry that cannot be reached", async () => {
  assert.deepEqual(await checkForUpdate("0.0.4", async () => "0.0.10"), {
    currentVersion: "0.0.4",
    latestVersion: "0.0.10",
    updateAvailable: true,
  });
  assert.equal((await checkForUpdate("0.1.0", async () => "0.1.0")).updateAvailable, false);
  assert.equal((await checkForUpdate("0.2.0", async () => "0.1.0")).updateAvailable, false);
  await assert.rejects(
    checkForUpdate("0.1.0", () =>
      fetchLatestVersion("https://registry.invalid", async () => new Response("", { status: 503 })),
    ),
    { code: "update_check_failed" },
  );
});
