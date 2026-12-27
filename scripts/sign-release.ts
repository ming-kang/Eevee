import { createPrivateKey, createPublicKey, type KeyObject, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "rolldown";
import {
  assertVersion,
  compareVersions,
  LAYERS,
  type Layers,
  RELEASES_URL,
  sha256,
} from "../packages/engine/src/release.ts";

const TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64"];

export async function signRelease(options: {
  directory: string;
  version: string;
  automaticFrom: string;
  key: KeyObject;
  targets?: string[];
  url?: string;
}) {
  const { directory, version, automaticFrom, key, url = RELEASES_URL } = options;
  assertVersion(version);
  assertVersion(automaticFrom);
  if (compareVersions(automaticFrom, version) > 0)
    throw new Error("Invalid automatic update range");
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 signing key");
  const publicKey = createPublicKey(key).export({ format: "pem", type: "spki" }).toString();
  const targets: Record<string, Layers> = {};
  const values: Record<string, string> = { BASE: `${url}/download/v${version}`, VERSION: version };
  for (const target of options.targets ?? TARGETS) {
    const layers = {} as Layers;
    for (const layer of LAYERS) {
      layers[layer] = await sha256(join(directory, `${layer}-${target}.tar.gz`));
    }
    targets[target] = layers;
    values[`RUNTIME_${target}`] = layers.runtime;
  }
  const manifest = { version, automaticFrom, targets };
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString("base64");
  await writeFile(
    join(directory, "release.json"),
    JSON.stringify({ manifest, signature }, null, 2),
  );

  const installer = join(directory, "install.mjs");
  await build({
    input: resolve("scripts/install.ts"),
    platform: "node",
    resolve: { conditionNames: ["eevee-source", "node", "import"] },
    transform: { define: { __EEVEE_FEED__: JSON.stringify({ url, publicKey }) } },
    output: { file: installer, format: "esm", codeSplitting: false },
  });
  values.INSTALL_SHA256 = await sha256(installer);
  for (const name of ["install.ps1", "install.sh"]) {
    const template = await readFile(join("scripts", name), "utf8");
    const script = template.replace(
      /@@([\w-]+)@@/g,
      (_, key: string) => values[key] ?? "unsupported",
    );
    await writeFile(join(directory, name), script);
  }
}

if (import.meta.main) {
  const version = process.env.EEVEE_VERSION;
  const secret = process.env.EEVEE_SIGNING_KEY;
  const output = process.argv[2];
  if (!version || !secret || !output)
    throw new Error("Set EEVEE_VERSION and EEVEE_SIGNING_KEY and specify the archive directory");
  await signRelease({
    directory: resolve(output),
    key: createPrivateKey(secret),
    version,
    automaticFrom: process.env.EEVEE_AUTOMATIC_FROM || version,
  });
}
