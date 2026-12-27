import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { assertVersion, LAYERS, TARGET } from "../packages/engine/src/release.ts";
import { signRelease } from "./sign-release.ts";

const run = promisify(execFile);
const windows = process.platform === "win32";
const [source, nextSource, nextVersion] = process.argv.slice(2);
const version = process.env.EEVEE_VERSION;
assertVersion(version);
if (!source)
  throw new Error("Usage: npm run release:verify -- <archives> [second-archives second-version]");
const root = await mkdtemp(join(tmpdir(), "eevee-release-"));
const prefix = join(root, "Eevee 本地");
const bin = join(prefix, "bin");
const env = {
  ...process.env,
  EEVEE_INSTALL_DIR: prefix,
  EEVEE_NO_MODIFY_PATH: "1",
  EEVEE_HOME: join(root, "data"),
  PI_OFFLINE: "1",
};
const { privateKey } = generateKeyPairSync("ed25519");
const downloads: string[] = [];
let latest = version;
let corrupt = false;
const server = createServer((req, res) => {
  const route = req.url?.replace("/latest/download/", `/download/v${latest}/`);
  const match = /^\/download\/v(\d{2}\.\d{4}\.\d+)\/([\w.-]+)$/.exec(route ?? "");
  if (!match?.[1] || !match[2]) return res.writeHead(404).end();
  const asset = basename(match[2]);
  if (asset.endsWith(".tar.gz")) downloads.push(asset);
  if (corrupt && asset.startsWith("app-")) return res.end("damaged archive");
  const stream = createReadStream(join(root, match[1], asset));
  stream.on("error", () => res.writeHead(404).end());
  stream.pipe(res);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");
const url = `http://127.0.0.1:${address.port}`;

async function publish(from: string, tag: string) {
  const directory = join(root, tag);
  await mkdir(directory);
  for (const layer of LAYERS) {
    const name = `${layer}-${TARGET}.tar.gz`;
    await copyFile(join(from, name), join(directory, name));
  }
  await signRelease({
    directory,
    version: tag,
    key: privateKey,
    automaticFrom: latest,
    targets: [TARGET],
    url,
  });
  latest = tag;
  return directory;
}

async function ev(...args: string[]) {
  const file = windows ? (process.env.ComSpec ?? "cmd.exe") : join(bin, "ev");
  const result = await run(file, windows ? ["/d", "/c", "ev.cmd", ...args] : args, {
    cwd: bin,
    env,
    timeout: 90_000,
  });
  return result.stdout.trim();
}

let running = false;
try {
  const directory = await publish(source, version);
  if (windows) {
    await run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        join(directory, "install.ps1"),
      ],
      { cwd: root, env },
    );
  } else {
    const shell = join(directory, "install.sh");
    await writeFile(shell, (await readFile(shell, "utf8")).replaceAll("'=https'", "'=http'"));
    await run("sh", [shell], { cwd: root, env });
  }
  assert.equal(await ev("--version"), version);
  assert.deepEqual(downloads.sort(), LAYERS.map((name) => `${name}-${TARGET}.tar.gz`).sort());
  downloads.length = 0;
  assert.match(await ev("update", "--check"), /up to date/);
  await ev("start", "--port", "0", "--no-open");
  running = true;
  const status = JSON.parse(await ev("status", "--json"));
  assert.equal(status.version, version);
  assert.equal(status.running, true);
  const response = await fetch(status.url);
  assert.match(await response.text(), /<html/);
  const doctor = await runDoctor();
  assert.equal(doctor.engine.running, true);
  assert.equal(doctor.readiness.checked, true);
  if (nextSource) {
    assertVersion(nextVersion);
    await publish(nextSource, nextVersion);
    assert.match(await ev("update", "--check"), /Update available/);
    assert.deepEqual(downloads, []);
    corrupt = true;
    await assert.rejects(ev("update"), /Invalid SHA-256 for app/);
    assert.equal(await ev("--version"), version);
    assert.deepEqual(downloads, [`app-${TARGET}.tar.gz`]);
    downloads.length = 0;
    corrupt = false;
    await ev("update", "--automatic");
    assert.deepEqual(downloads, [`app-${TARGET}.tar.gz`]);
    assert.equal(await ev("--version"), nextVersion);
    assert.equal(JSON.parse(await ev("status", "--json")).pid, status.pid);
    await ev("restart");
    assert.equal(JSON.parse(await ev("status", "--json")).version, nextVersion);
  }
  console.log(
    `Verified ${TARGET}: bootstrap, signed releases, launcher, Engine, Web UI and doctor${nextSource ? ", app-only update and restart" : ""}.`,
  );
} finally {
  server.close();
  if (running) await ev("stop");
  await rm(root, { recursive: true, force: true, maxRetries: 10 });
}

async function runDoctor() {
  try {
    return JSON.parse(await ev("doctor", "--json"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1 && "stdout" in error)
      return JSON.parse(String(error.stdout));
    throw error;
  }
}
