import { rmSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { installation, type Layers } from "@eevee/engine/release";

export function pinEngineVersion(): () => void {
  if (!installation()) return () => {};
  const marker = join(dirname(process.execPath), `.running-${process.pid}`);
  writeFileSync(marker, "");
  return () => rmSync(marker, { force: true });
}

async function inUse(directory: string) {
  for (const name of await readdir(directory)) {
    const pid = /^\.running-(\d+)$/.exec(name)?.[1];
    if (!pid) continue;
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
    }
  }
  return false;
}

export async function pruneVersions(root: string, keep: string[]) {
  const versions = join(root, "versions");
  const retained = new Set<string>();
  for (const entry of await readdir(versions, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d{2}\.\d{4}\.\d+$/.test(entry.name)) continue;
    const directory = join(versions, entry.name);
    const receipt = JSON.parse(await readFile(join(directory, "installation.json"), "utf8")) as {
      version: string;
      layers: Layers;
    };
    if (receipt.version !== entry.name) throw new Error(`Unexpected installation: ${directory}`);
    if (keep.includes(entry.name) || (await inUse(directory))) {
      for (const digest of Object.values(receipt.layers)) retained.add(digest);
    } else {
      await rm(directory, { recursive: true });
    }
  }
  for (const layer of ["runtime", "fonts", "dependencies"]) {
    const directory = join(root, "layers", layer);
    for (const digest of await readdir(directory)) {
      if (/^[a-f0-9]{64}$/.test(digest) && !retained.has(digest))
        await rm(join(directory, digest), { recursive: true });
    }
  }
}
