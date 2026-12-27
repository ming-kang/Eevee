import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { entries } from "tar";
import { LAYERS, type Layer, sha256, TARGET } from "../packages/engine/src/release.ts";
import { packageRelease } from "./package-release.ts";

test("clean builds share runtime, dependency and font digests even when the application changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eevee-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function file(base: string, name: string, body = name) {
    const path = join(base, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    return path;
  }
  const font = await file(root, "dist/web/assets/font.woff2");
  for (const name of [
    "package.json",
    "package-lock.json",
    "LICENSE",
    "CHANGELOG.md",
    "dist/cli.js",
    "dist/cli-runtime.js",
    "dist/web/index.html",
    "dist/web/assets/script.js",
    "src/secret.ts",
  ]) {
    await file(root, name);
  }
  const options = {
    outputDir: join(root, "out"),
    repoRoot: root,
    execPath: await file(root, "runtime"),
    license: await file(root, "runtime-license"),
    runNpmCi: async (cwd: string) => {
      assert.notEqual(cwd, root);
      assert.equal(await readFile(join(cwd, "package-lock.json"), "utf8"), "package-lock.json");
      await file(cwd, "node_modules/.bin/tool");
      await file(cwd, "node_modules/.package-lock.json");
      await file(cwd, "node_modules/@earendil-works/pi-ai/index.js");
    },
  };
  const archive = (layer: Layer) => join(options.outputDir, `${layer}-${TARGET}.tar.gz`);
  const hashes = () => Promise.all(LAYERS.map((layer) => sha256(archive(layer))));
  await packageRelease(options);
  const original = await hashes();
  const expected: Record<Layer, string[]> = {
    app: [
      "CHANGELOG.md",
      "LICENSE",
      "cli-runtime.js",
      "cli.js",
      "package.json",
      "web/assets/script.js",
      "web/index.html",
    ],
    fonts: ["web/assets/font.woff2"],
    dependencies: ["node_modules/@earendil-works/pi-ai/index.js"],
    runtime: ["LICENSE.node", process.platform === "win32" ? "node.exe" : "node"],
  };
  for (const layer of LAYERS) {
    const paths = [];
    for await (const entry of entries(await readFile(archive(layer)))) {
      paths.push(entry.path);
      assert.equal(entry.type, "File");
      if (entry.path.startsWith("node") && layer === "runtime") assert.equal(entry.mode, 0o755);
      await entry.text();
    }
    assert.deepEqual(paths, expected[layer]);
  }
  await utimes(font, 1, 1);
  await packageRelease(options);
  assert.deepEqual(await hashes(), original);
  await file(root, "dist/cli.js", "new version");
  await packageRelease(options);
  const updated = await hashes();
  assert.deepEqual(
    LAYERS.filter((_, i) => original[i] !== updated[i]),
    ["app"],
  );
  await rm(font);
  await assert.rejects(packageRelease(options), /Empty layer/);
  assert.deepEqual(await hashes(), updated);
});
