import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compareVersions, fetchRelease, TARGET } from "../src/release.ts";
import { checkForUpdate } from "../src/update-check.ts";

const layers = {
  runtime: "a".repeat(64),
  fonts: "b".repeat(64),
  dependencies: "c".repeat(64),
  app: "d".repeat(64),
};

test("CalVer compares dates and same-day builds numerically, rejecting invalid dates", () => {
  assert.equal(compareVersions("26.1227.9", "26.1227.10"), -1);
  assert.equal(compareVersions("27.0101.1", "26.1231.100"), 1);
  assert.equal(compareVersions("28.0229.1", "28.0229.1"), 0);
  for (const invalid of [
    "26.0229.1",
    "27.0100.1",
    "26.1301.1",
    "26.0301.01",
    "26.0301.0",
    "../dev",
  ]) {
    assert.throws(() => compareVersions(invalid, "26.1201.1"), /Invalid Eevee version/);
  }
});

test("release discovery authenticates the manifest before trusting target hashes or upgrade policy", async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const feed = {
    url: "https://example.test/releases",
    publicKey: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
  const manifest = {
    version: "27.0101.2",
    automaticFrom: "26.1228.1",
    targets: { [TARGET]: layers },
  };
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString(
    "base64",
  );
  t.mock.method(globalThis, "fetch", async () => Response.json({ manifest, signature }));
  assert.equal((await fetchRelease(feed)).layers.app, layers.app);
  await assert.rejects(fetchRelease(feed, "27.0101.1"), /Expected Eevee/);
  manifest.automaticFrom = "26.0101.1";
  await assert.rejects(fetchRelease(feed), /signature/);
});

test("Diagnostics shows a local restart even offline, otherwise distinguishes automatic and manual updates", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eevee-updates-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = { root, feed: { url: "", publicKey: "" } };
  const current = "26.1227.1";
  const next = "26.1227.2";
  await writeFile(join(root, "current"), current);
  const latest = async () => ({ version: next, automaticFrom: current, layers });
  assert.equal((await checkForUpdate(current, install, latest)).action, "update");
  assert.equal(
    (
      await checkForUpdate(current, install, async () => ({
        version: next,
        automaticFrom: next,
        layers,
      }))
    ).action,
    "confirm",
  );
  const offline = async () => {
    throw new Error("offline");
  };
  await assert.rejects(checkForUpdate(current, install, offline), { code: "update_check_failed" });
  await writeFile(join(root, "current"), next);
  assert.deepEqual(await checkForUpdate(current, install, offline), {
    currentVersion: current,
    latestVersion: next,
    action: "restart",
  });
  assert.equal((await checkForUpdate(next, install, latest)).action, "none");
});
