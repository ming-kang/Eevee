import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { gunzipSync } from "node:zlib";

type PackageManifest = {
  name: string;
  version: string;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
};

const [installSpecArg, expectedVersionArg] = process.argv.slice(2);
if (!installSpecArg) {
  console.error(
    "Usage: node scripts/verify-package-install.ts <tarball-or-package-spec> [expected-version]",
  );
  process.exit(1);
}
const installSpec: string = installSpecArg;

const sourcePackage = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as PackageManifest;
const expectedVersion = expectedVersionArg ?? sourcePackage.version;
const expectedRuntimePackages = Object.keys(sourcePackage.dependencies ?? {});
const installPath = resolve(process.cwd(), installSpec);
const installDirectory = mkdtempSync(join(tmpdir(), "astralyn-eevee-package-smoke-"));
const packageDirectory = join(installDirectory, "node_modules", "@astralyn", "eevee");
const eeveeHome = join(installDirectory, "eevee-home");
const npmCliPath = process.env.npm_execpath;
if (!npmCliPath) {
  throw new Error("Run this verifier through `npm run verify:package-install -- <package-spec>`.");
}
const npmCli: string = npmCliPath;

const smokeEnvironment: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: installDirectory,
  USERPROFILE: installDirectory,
  XDG_CONFIG_HOME: join(installDirectory, "config"),
  XDG_CACHE_HOME: join(installDirectory, "cache"),
  EEVEE_HOME: eeveeHome,
  NO_COLOR: "1",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
};
delete smokeEnvironment.npm_config_allow_scripts;

function assertEqual(actual: unknown, expected: unknown, description: string): void {
  if (actual !== expected) {
    throw new Error(`${description}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function readInstalledPackage(packageName: string): PackageManifest {
  const segments = packageName.split("/");
  const rootCandidate = join(installDirectory, "node_modules", ...segments, "package.json");
  const nestedCandidate = join(packageDirectory, "node_modules", ...segments, "package.json");
  const candidates =
    packageName === "@astralyn/eevee" ? [rootCandidate] : [nestedCandidate, rootCandidate];
  const manifestPath = candidates.find((candidate) => existsSync(candidate));
  if (!manifestPath) {
    throw new Error(`Installed package cannot resolve its runtime dependency ${packageName}.`);
  }
  return JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
}

function readTarballManifest(tarball: Buffer): PackageManifest {
  const archive = gunzipSync(tarball);
  const readField = (header: Buffer, start: number, end: number) =>
    header.subarray(start, end).toString("utf8").replace(/\0.*$/s, "").trim();
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512);
    const entryName = readField(header, 0, 100);
    if (!entryName) break;
    const size = Number.parseInt(readField(header, 124, 136), 8);
    if (entryName === "package/package.json") {
      return JSON.parse(
        archive.subarray(offset + 512, offset + 512 + size).toString("utf8"),
      ) as PackageManifest;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${installSpec} has no package/package.json.`);
}

async function serveTarball(tarball: string) {
  const bytes = readFileSync(tarball);
  const manifest = readTarballManifest(bytes);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const server = createServer((request, response) => {
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    if (decodeURIComponent(request.url ?? "") === `/${manifest.name}`) {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          name: manifest.name,
          "dist-tags": { latest: manifest.version },
          versions: {
            [manifest.version]: {
              ...manifest,
              dist: { tarball: `${origin}/package.tgz`, integrity },
            },
          },
        }),
      );
    } else if (request.url === "/package.tgz") {
      response.end(bytes);
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const scope = manifest.name.split("/")[0];
  const port = (server.address() as AddressInfo).port;
  return {
    installArguments: [
      `--${scope}:registry=http://127.0.0.1:${port}/`,
      `${manifest.name}@${manifest.version}`,
    ],
    close: () => server.close(),
  };
}

function runBinResult(
  binPath: string,
  args: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const command = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : binPath;
  const commandArgs = process.platform === "win32" ? ["/d", "/c", binPath, ...args] : [...args];
  const result = spawnSync(command, commandArgs, {
    cwd: installDirectory,
    encoding: "utf8",
    env: smokeEnvironment,
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function runBin(binPath: string, args: readonly string[]): string {
  const command = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : binPath;
  const commandArgs = process.platform === "win32" ? ["/d", "/c", binPath, ...args] : [...args];
  return execFileSync(command, commandArgs, {
    cwd: installDirectory,
    encoding: "utf8",
    env: smokeEnvironment,
    timeout: 30_000,
    windowsHide: true,
  }).trim();
}

async function verifyInstallation(): Promise<void> {
  const installedBinPath = join(
    installDirectory,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "ev.cmd" : "ev",
  );
  let started = false;
  try {
    writeFileSync(
      join(installDirectory, "package.json"),
      JSON.stringify(
        { name: "astralyn-eevee-package-smoke", version: "1.0.0", private: true },
        null,
        2,
      ),
    );

    const registry = existsSync(installPath) ? await serveTarball(installPath) : undefined;
    try {
      const npm = spawn(
        process.execPath,
        [
          npmCli,
          "install",
          "--omit=dev",
          "--ignore-scripts",
          "--save-exact",
          ...(registry?.installArguments ?? [installSpec]),
        ],
        { cwd: installDirectory, env: smokeEnvironment, stdio: "inherit" },
      );
      const [exitCode] = await once(npm, "close");
      if (exitCode !== 0) {
        throw new Error(`npm install ${installSpec} exited with code ${String(exitCode)}.`);
      }
    } finally {
      registry?.close();
    }

    const installed = readInstalledPackage("@astralyn/eevee");
    assertEqual(installed.name, "@astralyn/eevee", "installed package name");
    assertEqual(installed.version, expectedVersion, "installed package version");
    assertEqual(installed.bin?.ev, "dist/cli.js", "installed ev binary target");

    for (const packageName of expectedRuntimePackages) {
      const expectedDep = installed.dependencies?.[packageName];
      if (!expectedDep) {
        throw new Error(`Root package is missing required runtime dependency ${packageName}.`);
      }
      assertEqual(readInstalledPackage(packageName).version, expectedDep, `${packageName} version`);
    }

    for (const relativePath of [
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
      "dist/cli.js",
      "dist/cli-runtime.js",
      "dist/web/index.html",
    ]) {
      const fullPath = join(packageDirectory, ...relativePath.split("/"));
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
        throw new Error(`Installed package is missing ${relativePath}.`);
      }
    }

    if (
      !readFileSync(join(packageDirectory, "dist", "cli.js"), "utf8").startsWith(
        "#!/usr/bin/env node",
      )
    ) {
      throw new Error("Installed dist/cli.js is missing its shebang.");
    }

    for (const forbidden of ["apps", "packages", "scripts", "docs", "DESIGN.md"]) {
      if (existsSync(join(packageDirectory, forbidden))) {
        throw new Error(`Installed package unexpectedly contains ${forbidden}.`);
      }
    }

    if (!existsSync(installedBinPath)) {
      throw new Error("npm did not create the ev executable in node_modules/.bin.");
    }

    assertEqual(runBin(installedBinPath, ["--version"]), expectedVersion, "CLI version");

    const stoppedStatus = JSON.parse(runBin(installedBinPath, ["status", "--json"])) as {
      running: boolean;
      version: string;
    };
    assertEqual(stoppedStatus.running, false, "initial status.running");
    assertEqual(stoppedStatus.version, expectedVersion, "initial status.version");

    runBin(installedBinPath, ["start", "--port", "0", "--no-open"]);
    started = true;

    const runningStatus = JSON.parse(runBin(installedBinPath, ["status", "--json"])) as {
      running: boolean;
      url?: string;
    };
    assertEqual(runningStatus.running, true, "started status.running");
    if (!runningStatus.url) throw new Error("Started status is missing url.");

    const webResponse = await fetch(runningStatus.url);
    assertEqual(webResponse.status, 200, "Web UI HTTP status");
    const html = await webResponse.text();
    if (!html.includes("<html")) {
      throw new Error("Web UI response did not return HTML.");
    }

    const doctorResult = runBinResult(installedBinPath, ["doctor", "--json"]);
    const doctor = JSON.parse(doctorResult.stdout) as {
      ok: boolean;
      engine: { running: boolean };
      readiness: { checked: boolean };
    };
    assertEqual(doctorResult.status, doctor.ok ? 0 : 1, "doctor exit status");
    assertEqual(doctor.engine.running, true, "doctor.engine.running");
    assertEqual(doctor.readiness.checked, true, "doctor.readiness.checked");

    runBin(installedBinPath, ["stop"]);
    started = false;

    const afterStop = JSON.parse(runBin(installedBinPath, ["status", "--json"])) as {
      running: boolean;
    };
    assertEqual(afterStop.running, false, "stopped status.running");

    console.log(
      `Verified clean installation of @astralyn/eevee@${expectedVersion} from ${installSpec}.`,
    );
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally {
    if (started && existsSync(installedBinPath)) {
      try {
        runBin(installedBinPath, ["stop"]);
      } catch {
        // Best-effort cleanup of smoke daemon before deleting temp dir.
      }
    }
    rmSync(installDirectory, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  }
}

await verifyInstallation();
