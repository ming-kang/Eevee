import { execFile } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  assetUrl,
  compareVersions,
  type Installation,
  installedVersion,
  type Layer,
  type Release,
  sha256,
} from "@eevee/engine/release";
import { extract } from "tar";
import { pruneVersions } from "./retention.ts";

const windows = process.platform === "win32";
const executable = windows ? "node.exe" : "node";
const launcher = windows ? "ev.cmd" : "ev";
const script = windows
  ? `@echo off\r
setlocal DisableDelayedExpansion\r
set "version="\r
set /p version=<"%~dp0..\\current"\r
if not defined version exit /b 1\r
"%~dp0..\\versions\\%version%\\node.exe" "%~dp0..\\versions\\%version%\\cli.js" %*\r
exit /b %errorlevel%\r
`
  : `#!/bin/sh
set -eu
root=$(dirname "$0")/..
IFS= read -r version < "$root/current"
exec "$root/versions/$version/node" "$root/versions/$version/cli.js" "$@"
`;

async function unpack(
  install: Installation,
  release: Release,
  layer: Layer,
  stage: string,
  archive?: string,
): Promise<string> {
  const digest = release.layers[layer];
  const cache = join(install.root, "layers", layer, digest);
  if (layer !== "app" && existsSync(cache)) return cache;
  const directory = join(stage, layer);
  await mkdir(directory);
  if (!archive) {
    archive = join(stage, `${layer}.tar.gz`);
    const response = await fetch(assetUrl(install.feed, release.version, layer), {
      signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok || !response.body)
      throw new Error(`Could not download ${layer} (HTTP ${response.status})`);
    await pipeline(response.body, createWriteStream(archive, { flags: "wx" }));
  }
  if ((await sha256(archive)) !== digest) throw new Error(`Invalid SHA-256 for ${layer}`);
  await extract({ file: archive, cwd: directory, strict: true });
  if (layer === "app") return directory;
  await mkdir(dirname(cache), { recursive: true });
  await rename(directory, cache);
  return cache;
}

async function shareFile(source: string, destination: string) {
  try {
    await link(source, destination);
  } catch (error) {
    if (
      !["EXDEV", "ENOTSUP", "EPERM", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      throw error;
    await copyFile(source, destination);
  }
}

async function addFonts(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) await addFonts(from, to);
    else if (entry.isFile()) await shareFile(from, to);
  }
}

async function assemble(install: Installation, release: Release, stage: string, archive?: string) {
  const runtime = await unpack(install, release, "runtime", stage, archive);
  const dependencies = await unpack(install, release, "dependencies", stage);
  const fonts = await unpack(install, release, "fonts", stage);
  const app = await unpack(install, release, "app", stage);
  await shareFile(join(runtime, executable), join(app, executable));
  await symlink(
    join(dependencies, "node_modules"),
    join(app, "node_modules"),
    windows ? "junction" : "dir",
  );
  await addFonts(join(fonts, "web"), join(app, "web"));
  if (!(await stat(join(app, "web", "index.html"))).isFile()) throw new Error("Missing Web UI");
  await writeFile(
    join(app, "installation.json"),
    JSON.stringify({ feed: install.feed, ...release }),
  );
  const { stdout } = await promisify(execFile)(
    join(app, executable),
    [join(app, "cli.js"), "--version"],
    {
      cwd: app,
      windowsHide: true,
      timeout: 30_000,
    },
  );
  if (stdout.trim() !== release.version)
    throw new Error(`Expected Eevee ${release.version}, got ${stdout.trim()}`);
  return app;
}

export async function installRelease(
  install: Installation,
  release: Release,
  options: { runtimeArchive?: string; automatic?: boolean; allowBreaking?: boolean } = {},
): Promise<boolean> {
  const { root } = install;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(root, "install.lock"));
  try {
    lock.exec("BEGIN IMMEDIATE");
    const pointer = join(root, "current");
    const bin = join(root, "bin", launcher);
    const current = existsSync(pointer) ? installedVersion(root) : undefined;
    if (current) {
      if (compareVersions(current, release.version) >= 0) return false;
      if (compareVersions(current, release.automaticFrom) < 0 && !options.allowBreaking) {
        if (options.automatic) return false;
        throw new Error(
          "This update may require a fresh data directory. Read the release notes, then use ev update --allow-breaking to confirm.",
        );
      }
    } else if (existsSync(bin) && (await readFile(bin, "utf8")) !== script) {
      throw new Error(`Refusing to replace an existing launcher: ${bin}`);
    }
    const stage = await mkdtemp(join(root, ".install-"));
    try {
      const app = await assemble(install, release, stage, options.runtimeArchive);
      const destination = join(root, "versions", release.version);
      await mkdir(dirname(destination), { recursive: true });
      if (existsSync(destination)) {
        const receipt = JSON.parse(await readFile(join(destination, "installation.json"), "utf8"));
        if (receipt.version !== release.version || receipt.layers?.app !== release.layers.app) {
          throw new Error(`Refusing to replace an unknown installation: ${destination}`);
        }
        // A previous installer may have exited between staging this version and switching current.
        await rename(destination, join(stage, "unselected"));
      }
      await rename(app, destination);
      let created = false;
      try {
        await writeFile(join(stage, "current"), `${release.version}\n`);
        if (!existsSync(bin)) {
          await mkdir(dirname(bin), { recursive: true });
          await writeFile(bin, script, { mode: 0o755, flag: "wx" });
          created = true;
        }
        await rename(join(stage, "current"), pointer);
      } catch (error) {
        if (created) await rm(bin, { force: true });
        await rm(destination, { recursive: true, force: true });
        throw error;
      }
      if (current) {
        await pruneVersions(root, [current, release.version]).catch((error) =>
          console.warn("Could not prune older versions:", error),
        );
      }
      return true;
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  } finally {
    lock.close();
  }
}
