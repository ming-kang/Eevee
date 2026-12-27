import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installedVersion, type Release } from "@eevee/engine/release";
import { installRelease } from "../src/installation.ts";
import { pruneVersions } from "../src/retention.ts";

const layers = {
  runtime: "1".repeat(64),
  fonts: "2".repeat(64),
  dependencies: "3".repeat(64),
  app: "4".repeat(64),
};

test("an update never downgrades, skips a breaking boundary and leaves the selected version intact on verification failure", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eevee-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const current = "26.1227.1";
  const install = { root, feed: { url: "https://example.invalid", publicKey: "" } };
  const next: Release = { version: "26.1227.3", automaticFrom: "26.1227.2", layers };
  await writeFile(join(root, "current"), current);
  const downloads: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    downloads.push(url);
    return new Response("invalid");
  });
  assert.equal(await installRelease(install, { ...next, version: "26.1226.9" }), false);
  assert.equal(await installRelease(install, next, { automatic: true }), false);
  await assert.rejects(installRelease(install, next), /--allow-breaking/);
  assert.deepEqual(downloads, []);
  await assert.rejects(
    installRelease(install, next, { allowBreaking: true }),
    /Invalid SHA-256 for runtime/,
  );
  assert.equal(downloads.length, 1);
  assert.equal(installedVersion(root), current);
  assert.equal(existsSync(join(root, "layers", "runtime", layers.runtime)), false);
  for (const layer of ["runtime", "fonts", "dependencies"] as const) {
    await mkdir(join(root, "layers", layer, layers[layer]), { recursive: true });
  }
  await assert.rejects(
    installRelease(install, { ...next, automaticFrom: current }, { automatic: true }),
    /Invalid SHA-256 for app/,
  );
  assert.equal(downloads.length, 2);
  assert.match(downloads[1] ?? "", /download\/v26\.1227\.3\/app-/);
  assert.equal(installedVersion(root), current);
});

test("garbage collection keeps every running Engine and its dependencies, including other data homes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eevee-retention-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["runtime", "fonts", "dependencies"])
    await mkdir(join(root, "layers", name), { recursive: true });
  for (const build of [1, 2, 3]) {
    const version = `26.1201.${build}`;
    const dir = join(root, "versions", version);
    const dependencies = String(build + 4).repeat(64);
    await mkdir(dir, { recursive: true });
    await mkdir(join(root, "layers", "dependencies", dependencies));
    await writeFile(
      join(dir, "installation.json"),
      JSON.stringify({ version, layers: { ...layers, dependencies } }),
    );
    if (build === 1) await writeFile(join(dir, `.running-${process.pid}`), "");
  }
  await writeFile(join(root, "current"), "26.1201.3");
  await pruneVersions(root, ["26.1201.3"]);
  assert.equal(existsSync(join(root, "versions", "26.1201.2")), false);
  assert.equal(existsSync(join(root, "layers", "dependencies", "6".repeat(64))), false);
  assert.equal(existsSync(join(root, "layers", "dependencies", "5".repeat(64))), true);
  assert.equal(existsSync(join(root, "versions", "26.1201.1")), true);
  assert.equal(await readFile(join(root, "current"), "utf8"), "26.1201.3");
});
