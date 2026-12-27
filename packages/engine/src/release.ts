import { createHash, verify } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const RELEASES_URL = "https://github.com/ming-kang/Eevee/releases";
export const TARGET = `${process.platform}-${process.arch}`;
export const LAYERS = ["runtime", "dependencies", "fonts", "app"] as const;
export type Layer = (typeof LAYERS)[number];
export type Layers = Record<Layer, string>;
export type Feed = { url: string; publicKey: string };
export type Release = { version: string; automaticFrom: string; layers: Layers };
export type Installation = { root: string; feed: Feed };

export async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export function assertVersion(value: unknown): asserts value is string {
  if (typeof value === "string" && /^\d{2}\.\d{4}\.[1-9]\d*$/.test(value)) {
    const year = 2000 + Number(value.slice(0, 2));
    const month = Number(value.slice(3, 5));
    const day = Number(value.slice(5, 7));
    const utc = new Date(Date.UTC(year, month - 1, day));
    if (
      utc.getUTCMonth() + 1 === month &&
      utc.getUTCDate() === day &&
      Number.isSafeInteger(Number(value.slice(8)))
    )
      return;
  }
  throw new Error(`Invalid Eevee version (expected YY.MMDD.N): ${value}`);
}

export function compareVersions(a: string, b: string): number {
  assertVersion(a);
  assertVersion(b);
  const dateA = a.slice(0, 7);
  const dateB = b.slice(0, 7);
  return dateA === dateB
    ? Math.sign(Number(a.slice(8)) - Number(b.slice(8)))
    : dateA < dateB
      ? -1
      : 1;
}

export function installedVersion(root: string): string {
  const version = readFileSync(join(root, "current"), "utf8").trim();
  assertVersion(version);
  return version;
}

export function installation(executable = process.execPath): Installation | undefined {
  const dir = dirname(executable);
  if (basename(dirname(dir)) !== "versions" || !/^\d{2}\.\d{4}\./.test(basename(dir))) return;
  const { feed } = JSON.parse(readFileSync(join(dir, "installation.json"), "utf8"));
  return { root: dirname(dirname(dir)), feed };
}

export function assetUrl(feed: Feed, version: string, layer: Layer): string {
  return `${feed.url}/download/v${version}/${layer}-${TARGET}.tar.gz`;
}

export async function fetchRelease(feed: Feed, version?: string): Promise<Release> {
  if (version !== undefined) assertVersion(version);
  const path = version ? `download/v${version}` : "latest/download";
  const response = await fetch(`${feed.url}/${path}/release.json`, {
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Could not fetch Eevee release (HTTP ${response.status})`);
  const { manifest, signature } = (await response.json()) as {
    manifest: { version: string; automaticFrom: string; targets: Record<string, Layers> };
    signature: string;
  };
  if (
    !manifest ||
    typeof signature !== "string" ||
    !verify(
      null,
      Buffer.from(JSON.stringify(manifest)),
      feed.publicKey,
      Buffer.from(signature, "base64"),
    )
  )
    throw new Error("Invalid Eevee release signature");
  assertVersion(manifest.version);
  assertVersion(manifest.automaticFrom);
  if (version && manifest.version !== version) throw new Error(`Expected Eevee ${version}`);
  const layers = manifest.targets?.[TARGET];
  if (!layers) throw new Error(`Unsupported release target: ${TARGET}`);
  for (const layer of LAYERS) {
    const hash = layers[layer];
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error(`Missing or invalid ${layer} for ${TARGET}`);
    }
  }
  return { version: manifest.version, automaticFrom: manifest.automaticFrom, layers };
}
