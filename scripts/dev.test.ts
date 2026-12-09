import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkWebDistStatus,
  isStartInvocation,
  parseLogsArgs,
  parsePortSpec,
  requiresWebDist,
  resolveStartPortArgs,
} from "./dev.ts";

test("requiresWebDist and isStartInvocation classify commands and flags", () => {
  assert.equal(requiresWebDist([]), true);
  assert.equal(requiresWebDist(["start"]), true);
  assert.equal(requiresWebDist(["--foreground"]), true);
  assert.equal(requiresWebDist(["--port", "4174"]), true);
  assert.equal(requiresWebDist(["--port=4174"]), true);
  assert.equal(requiresWebDist(["--no-open"]), true);
  assert.equal(requiresWebDist(["restart"]), true);
  assert.equal(requiresWebDist(["restart", "--help"]), false);
  assert.equal(requiresWebDist(["start", "--help"]), false);
  assert.equal(requiresWebDist(["stop"]), false);
  assert.equal(requiresWebDist(["status"]), false);
  assert.equal(requiresWebDist(["web"]), false);
  assert.equal(requiresWebDist(["logs"]), false);
  assert.equal(requiresWebDist(["--help"]), false);
  assert.equal(requiresWebDist(["build"]), false);
  assert.equal(requiresWebDist(["--unknown"]), false);

  assert.equal(isStartInvocation([]), true);
  assert.equal(isStartInvocation(["start"]), true);
  assert.equal(isStartInvocation(["--port=4174"]), true);
  assert.equal(isStartInvocation(["restart"]), false);
  assert.equal(isStartInvocation(["web"]), false);
});

test("parsePortSpec distinguishes default, explicit, and invalid ports", () => {
  assert.deepEqual(parsePortSpec([], {}), { kind: "default", port: 13300 });
  assert.deepEqual(parsePortSpec(["--port", "4175"], {}), { kind: "explicit", port: 4175 });
  assert.deepEqual(parsePortSpec(["start", "--port=4176"], {}), { kind: "explicit", port: 4176 });
  assert.deepEqual(parsePortSpec([], { EEVEE_PORT: "4180" }), { kind: "explicit", port: 4180 });
  assert.deepEqual(parsePortSpec(["--port", "abc"], {}), { kind: "invalid" });
  assert.deepEqual(parsePortSpec(["--port=99999"], {}), { kind: "invalid" });
});

test("parseLogsArgs parses follow and line count options", () => {
  assert.deepEqual(parseLogsArgs([]), { follow: false, lines: 50 });
  assert.deepEqual(parseLogsArgs(["-f", "-n", "20"]), { follow: true, lines: 20 });
  assert.deepEqual(parseLogsArgs(["--follow", "--lines=10"]), { follow: true, lines: 10 });
  assert.throws(() => parseLogsArgs(["-n", "0"]));
  assert.throws(() => parseLogsArgs(["--bogus"]));
});

test("checkWebDistStatus detects missing, fresh, and stale builds while ignoring tests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-dev-dist-"));
  const distIndex = join(dir, "dist", "index.html");
  const srcDir = join(dir, "src");
  const appFile = join(srcDir, "app.tsx");
  const testFile = join(srcDir, "app.test.ts");
  try {
    await mkdir(srcDir, { recursive: true });
    await writeFile(appFile, "export const x = 1;\n");
    await writeFile(testFile, "export const t = 1;\n");

    assert.equal(checkWebDistStatus(distIndex, [srcDir]), "missing");

    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(distIndex, "<html></html>\n");
    await utimes(appFile, 1000, 1000);
    await utimes(distIndex, 2000, 2000);
    await utimes(testFile, 3000, 3000);

    assert.equal(checkWebDistStatus(distIndex, [srcDir]), "fresh");

    await utimes(appFile, 3000, 3000);
    assert.equal(checkWebDistStatus(distIndex, [srcDir]), "stale");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveStartPortArgs falls back when default port is occupied and rejects explicit conflict", async () => {
  const notices: string[] = [];
  const deps = {
    isPortAvailable: async (port: number) => port !== 13300,
    findAvailablePort: async (startPort: number) => startPort,
    describePortOccupant: async () => "another Eevee Engine (pid 4192, different EEVEE_HOME)",
    log: (message: string) => notices.push(message),
  };

  assert.deepEqual(await resolveStartPortArgs([], {}, deps), ["--port", "13301"]);
  assert.equal(notices.length, 1);
  assert.match(notices[0] ?? "", /13300.*4192.*13301/);

  await assert.rejects(
    () => resolveStartPortArgs(["--port", "13300"], {}, deps),
    /Port 13300 is already in use by another Eevee Engine \(pid 4192/,
  );

  assert.deepEqual(await resolveStartPortArgs(["--port", "4175"], {}, deps), ["--port", "4175"]);
  assert.deepEqual(await resolveStartPortArgs(["--port", "0"], {}, deps), ["--port", "0"]);
  assert.deepEqual(await resolveStartPortArgs(["--port", "bad"], {}, deps), ["--port", "bad"]);
});
