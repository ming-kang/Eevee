import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ENGINE_VERSION, type EngineRuntimeState } from "@eevee/engine/runtime";
import { CommanderError } from "commander";
import { parseLineCount, parsePort, resolveDefaultPort, withDefaultCommand } from "../src/args.ts";
import { listRecentCrashes, recordCrash, takeCrashNotices } from "../src/crashes.ts";
import { formatDoctorReport, printDoctor, runDoctor } from "../src/doctor.ts";
import { createProgram, runCli } from "../src/index.ts";
import {
  extractStartupFailureDetail,
  openEngine,
  portFromUrl,
  printEngineStatus,
  restartEngine,
  startEngine,
} from "../src/lifecycle.ts";
import { formatLogLine, showLogs, tailLines } from "../src/logs.ts";
import { compareVersions, NPM_PACKAGE_NAME, resolveUpdateCommand, update } from "../src/update.ts";

function updateHarness(runningPid: number, restartedPid: number) {
  const commands: string[] = [];
  const restarts: Array<{ open?: boolean }> = [];
  const options = {
    runCommand: (c: string, a: readonly string[]) => commands.push(`${c} ${a.join(" ")}`),
    getStatus: async () => ({ pid: runningPid, url: "http://127.0.0.1:4173" }),
    restart: async (_e: string, _v: NodeJS.ProcessEnv, o?: { open?: boolean }) => {
      restarts.push({ open: o?.open });
      return { pid: restartedPid, url: "http://127.0.0.1:4173" };
    },
  };
  return { options, commands, restarts };
}

test("exposes redesigned CLI commands with start as default", () => {
  const program = createProgram();
  assert.deepEqual(
    program.commands.map((command) => command.name()),
    ["start", "stop", "restart", "open", "status", "logs", "doctor", "update"],
  );
  const byName = new Map(program.commands.map((command) => [command.name(), command]));
  const longs = (name: string) => byName.get(name)?.options.map((option) => option.long) ?? [];
  assert.ok(longs("start").includes("--foreground"));
  assert.ok(longs("start").includes("--no-open"));
  assert.ok(longs("logs").includes("--follow"));
});

test("bare ev and leading start options route to start; typos get a suggestion; -v prints the version", async (t) => {
  assert.deepEqual(withDefaultCommand([]), ["start"]);
  assert.equal(
    withDefaultCommand(["--no-open", "-p", "4000"]).join(" "),
    "start --no-open -p 4000",
  );
  assert.deepEqual(withDefaultCommand(["status", "--json"]), ["status", "--json"]);
  assert.deepEqual(withDefaultCommand(["statu"]), ["statu"]);
  for (const flag of ["-v", "--version", "-h", "--help"]) {
    assert.deepEqual(withDefaultCommand([flag]), [flag]);
  }

  const previousExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = previousExitCode;
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: unknown) => stdout.push(String(chunk)) > 0);
  t.mock.method(process.stderr, "write", (chunk: unknown) => stderr.push(String(chunk)) > 0);

  const isUnknown = (e: unknown) =>
    e instanceof CommanderError && e.code === "commander.unknownCommand";
  await assert.rejects(() => createProgram({}).parseAsync(["statu"], { from: "user" }), isUnknown);

  stderr.length = 0;
  await runCli(["statu"], {});
  assert.equal(process.exitCode, 1);
  assert.equal(stderr.join(""), "error: unknown command 'statu'\n(Did you mean status?)\n");

  stderr.length = 0;
  await runCli(["start"], { EEVEE_PORT: "nope" });
  assert.equal(process.exitCode, 1);
  assert.equal(
    stderr.join(""),
    'error: EEVEE_PORT must be an integer between 0 and 65535, got "nope".\n',
  );

  await runCli(["-v"], {});
  assert.equal(process.exitCode, 0);
  assert.equal(stdout.join(""), `${ENGINE_VERSION}\n`);
});

test("CLI entry and command modules keep heavy @eevee/engine imports lazy for fast cold startup", async () => {
  const indexSource = await readFile(new URL("../src/index.ts", import.meta.url), "utf8");
  const staticImports = [...indexSource.matchAll(/^\s*import\s+[^;]+from\s+"([^"]+)"/gm)].map(
    (match) => match[1],
  );
  assert.deepEqual(
    staticImports.sort(),
    ["./args.ts", "@eevee/engine/runtime", "commander", "node:fs", "node:url"].sort(),
  );

  for (const file of ["index.ts", "args.ts", "lifecycle.ts", "logs.ts", "doctor.ts", "update.ts"]) {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
    const eagerEngine = /^\s*import\s+(?!type\b)[^;]+from\s+"@eevee\/engine"/m.test(source);
    assert.equal(eagerEngine, false, `${file} must not statically import @eevee/engine`);
  }
});

test("parsePort and portFromUrl validate ports across commands", async (t) => {
  t.mock.method(process.stderr, "write", () => true);
  assert.equal(resolveDefaultPort({}), 13300);
  assert.equal(resolveDefaultPort({ EEVEE_PORT: " 4200 " }), 4200);
  assert.throws(() => resolveDefaultPort({ EEVEE_PORT: "nope" }), /EEVEE_PORT must be an integer/);
  assert.equal(parsePort("0"), 0);
  assert.equal(parsePort("13300"), 13300);
  assert.equal(parsePort("65535"), 65535);
  for (const invalid of ["", "-1", "65536", "abc", "13300.5", "13300a"]) {
    assert.throws(() => parsePort(invalid), /Port must be an integer between 0 and 65535/);
  }
  const ports = [
    portFromUrl("http://127.0.0.1:13300"),
    portFromUrl("http://127.0.0.1"),
    portFromUrl("x"),
  ];
  assert.equal(ports.join(","), "13300,,");

  await assert.rejects(
    () => createProgram().parseAsync(["start", "--port", "70000"], { from: "user" }),
    /option '-p, --port <port>' argument '70000' is invalid\. Port must be an integer between 0 and 65535/,
  );
  await assert.rejects(
    () => createProgram({ EEVEE_PORT: "nope" }).parseAsync(["start"], { from: "user" }),
    /EEVEE_PORT must be an integer between 0 and 65535, got "nope"/,
  );
  await assert.rejects(
    () => createProgram().parseAsync(["restart", "--port", "nope"], { from: "user" }),
    /Port must be an integer between 0 and 65535/,
  );
  await assert.rejects(
    () => createProgram().parseAsync(["open", "--port", "-5"], { from: "user" }),
    /Port must be an integer between 0 and 65535/,
  );
});

test("restartEngine preserves previous port, defaults open to false, honors --open/--port", async () => {
  const root = await mkdtemp(join(tmpdir(), "eevee-restart-"));
  try {
    type Seen = { calls: string[]; port?: number; open?: boolean };
    type Extra = { port?: number; open?: boolean };
    const harness = (status: EngineRuntimeState | undefined, extra: Extra = {}) => {
      const seen: Seen = { calls: [] };
      const deps = {
        ...extra,
        getStatus: async () => status,
        stop: async () => {
          seen.calls.push("stop");
          return true;
        },
        start: async (_e: string, _v: NodeJS.ProcessEnv, port: number, o?: Extra) => {
          seen.calls.push("start");
          seen.port = port;
          seen.open = o?.open;
          return { pid: 5678, url: `http://127.0.0.1:${port}` };
        },
      };
      return { seen, deps };
    };
    const running = { pid: 1234, url: "http://127.0.0.1:4999" };
    const first = harness(running);
    await restartEngine("entry.ts", { EEVEE_HOME: root }, first.deps);
    assert.deepEqual(first.seen.calls, ["stop", "start"]);
    assert.equal(first.seen.port, 4999);
    assert.equal(first.seen.open, false);
    const second = harness(running, { port: 4321, open: true });
    await restartEngine("entry.ts", { EEVEE_HOME: root }, second.deps);
    assert.equal(second.seen.port, 4321);
    assert.equal(second.seen.open, true);
    const third = harness(undefined);
    await restartEngine("entry.ts", { EEVEE_HOME: root, EEVEE_PORT: "4200" }, third.deps);
    assert.equal(third.seen.calls.includes("stop"), false);
    assert.equal(third.seen.port, 4200);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("openEngine opens running Engine URL or starts Engine when stopped", async (t) => {
  t.mock.method(console, "log", () => {});
  const root = await mkdtemp(join(tmpdir(), "eevee-open-"));
  try {
    type OpenSeen = { opened: string[]; startedWith?: { port: number; open?: boolean } };
    const seen: OpenSeen = { opened: [] };
    const depsFor = (status: EngineRuntimeState | undefined) => ({
      getStatus: async () => status,
      openBrowser: (url: string) => seen.opened.push(url),
      start: async (_e: string, _v: NodeJS.ProcessEnv, port: number, o?: { open?: boolean }) => {
        seen.startedWith = { port, open: o?.open };
        return { pid: 100, url: `http://127.0.0.1:${port}` };
      },
    });
    const env = { EEVEE_HOME: root };
    const running = await openEngine(
      "entry.ts",
      env,
      depsFor({ pid: 99, url: "http://127.0.0.1:4173" }),
    );
    assert.deepEqual(seen.opened, ["http://127.0.0.1:4173"]);
    assert.equal(seen.startedWith, undefined);
    assert.equal(running.pid, 99);
    await openEngine("entry.ts", env, { ...depsFor(undefined), port: 4444 });
    assert.deepEqual(seen.startedWith, { port: 4444, open: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("status --json prints clean machine-readable JSON without consuming crash notices", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eevee-status-json-"));
  const logs: string[] = [];
  const warning = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "log", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  try {
    recordCrash(root, "uncaughtException");
    const env = { EEVEE_HOME: root };

    await createProgram(env).parseAsync(["status", "--json"], { from: "user" });
    assert.equal(warning.mock.callCount(), 0);
    assert.equal(logs.length, 1);
    const stoppedJson = JSON.parse(logs[0] ?? "") as Record<string, unknown>;
    assert.deepEqual(stoppedJson, {
      running: false,
      version: ENGINE_VERSION,
      dataDir: root,
    });
    assert.equal(listRecentCrashes(root).filter((c) => !c.reported).length, 1);

    logs.length = 0;
    await printEngineStatus(env, {
      json: true,
      getStatus: async () => ({ pid: 4242, url: "http://127.0.0.1:4888" }),
    });
    const runningJson = JSON.parse(logs[0] ?? "") as Record<string, unknown>;
    assert.equal(runningJson.running, true);
    assert.equal(runningJson.pid, 4242);
    assert.equal(runningJson.port, 4888);
    assert.equal(runningJson.url, "http://127.0.0.1:4888");
    await createProgram(env).parseAsync(["status"], { from: "user" });
    await createProgram(env).parseAsync(["status"], { from: "user" });
    assert.equal(warning.mock.callCount(), 1);
    assert.match(String(warning.mock.calls[0]?.arguments[0]), /daemon crashed.*uncaughtException/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("logs handles missing file, slicing, JSON formatting/raw, and follow tailing", async () => {
  assert.equal(parseLineCount("50"), 50);
  assert.equal(parseLineCount("0"), 0);
  assert.throws(() => parseLineCount("-1"), /non-negative integer/);
  assert.throws(() => parseLineCount("abc"), /non-negative integer/);
  assert.equal(tailLines("a\r\nb\r\nc\r\n", 2), "b\nc\n");
  assert.equal(tailLines("a\nb\nc", 0), "");
  const at = "2026-12-12T01:41:36.822Z";
  const local = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ${pad(local.getHours())}:${pad(local.getMinutes())}:${pad(local.getSeconds())}`;
  const listen = `{"time":"${at}","pid":18716,"event":"engine.listen","port":13300}`;
  const failure = `{"time":"${at}","pid":1,"event":"llm.error","detail":{"status":429}}`;
  assert.equal(formatLogLine(listen), `${stamp}  engine.listen      pid=18716 port=13300`);
  assert.equal(formatLogLine(failure), `${stamp}  llm.error          pid=1 detail={"status":429}`);
  for (const passthrough of ["plain text", "{not json", '{"event":"x"}', "[1,2]", ""])
    assert.equal(formatLogLine(passthrough), passthrough);

  const root = await mkdtemp(join(tmpdir(), "eevee-logs-"));
  const env = { EEVEE_HOME: root };
  try {
    const missingChunks: string[] = [];
    await showLogs(env, { lines: 10, write: (chunk) => missingChunks.push(chunk) });
    assert.match(missingChunks.join(""), /No daemon log found/);

    const logFile = join(root, "daemon.log");
    await writeFile(logFile, "line1\nline2\nline3\nline4\n", "utf8");

    const sliced: string[] = [];
    await showLogs(env, { lines: 2, write: (chunk) => sliced.push(chunk) });
    assert.equal(sliced.join(""), "line3\nline4\n");
    await appendFile(logFile, `${listen}\r\nEevee is running\r\n`, "utf8");
    const formatted: string[] = [];
    await showLogs(env, { write: (chunk) => formatted.push(chunk) });
    assert.ok(formatted.join("").startsWith("line1\nline2\nline3\nline4\n"));
    const formattedText = formatted.join("");
    assert.ok(
      formattedText.includes(
        `${stamp}  engine.listen      pid=18716 port=13300\nEevee is running\n`,
      ),
    );
    const raw: string[] = [];
    await showLogs(env, { raw: true, write: (chunk) => raw.push(chunk) });
    assert.ok(raw.join("").includes(`${listen}\nEevee is running\n`));

    const followed: string[] = [];
    const controller = new AbortController();
    const followPromise = showLogs(env, {
      lines: 0,
      follow: true,
      signal: controller.signal,
      write: (chunk) => followed.push(chunk),
    });
    await delay(50);
    await appendFile(logFile, "line5", "utf8");
    await delay(300);
    assert.equal(followed.join(""), "");
    await appendFile(logFile, "\n", "utf8");
    const deadline = Date.now() + 2_000;
    while (!followed.join("").includes("line5") && Date.now() < deadline) await delay(30);
    await appendFile(logFile, listen.slice(0, 20), "utf8");
    await delay(300);
    assert.equal(followed.join(""), "line5\n");
    await appendFile(logFile, `${listen.slice(20)}\n`, "utf8");
    while (!followed.join("").includes("engine.listen") && Date.now() < deadline) await delay(30);
    controller.abort();
    await followPromise;
    assert.equal(followed.join(""), `line5\n${stamp}  engine.listen      pid=18716 port=13300\n`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("doctor checks Node version, dataDir, engine, non-destructive crashes, and /api/ready", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eevee-doctor-"));
  const env = { EEVEE_HOME: root };
  const logs: string[] = [];
  const previousExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = previousExitCode;
  });
  process.exitCode = undefined;
  t.mock.method(console, "log", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  try {
    recordCrash(root, "unhandledRejection");
    const stopped = async () => undefined;
    const stoppedReport = await runDoctor(env, { nodeVersion: "v26.1.0", getStatus: stopped });
    assert.equal(stoppedReport.ok, true);
    assert.equal(stoppedReport.node.ok, true);
    assert.equal(stoppedReport.dataDir.exists, true);
    assert.equal(stoppedReport.engine.running, false);
    assert.equal(stoppedReport.crashes.length, 1);
    assert.equal(stoppedReport.crashes[0]?.reported, false);
    assert.deepEqual(stoppedReport.readiness, { checked: false, reason: "Engine is stopped" });
    assert.equal(listRecentCrashes(root).filter((c) => !c.reported).length, 1);

    let requestedUrl: string | undefined;
    const runningReport = await printDoctor(env, {
      json: true,
      nodeVersion: "v26.2.0",
      getStatus: async () => ({ pid: 777, url: "http://127.0.0.1:4173" }),
      fetch: async (input) => {
        requestedUrl = String(input);
        return Response.json({
          ready: false,
          issues: [
            {
              code: "provider_unauthenticated",
              message: 'Provider "openai" is not authenticated.',
              area: "auth",
            },
          ],
        });
      },
    });
    assert.equal(requestedUrl, "http://127.0.0.1:4173/api/ready");
    assert.equal(runningReport.ok, false);
    assert.equal(process.exitCode, 1);
    assert.equal(runningReport.engine.running, true);
    assert.equal(runningReport.engine.port, 4173);
    assert.equal(runningReport.readiness.checked, true);
    if (runningReport.readiness.checked) {
      assert.equal(runningReport.readiness.ready, false);
      assert.equal(runningReport.readiness.issues.length, 1);
    }
    const parsedJson = JSON.parse(logs[0] ?? "") as typeof runningReport;
    assert.equal(parsedJson.engine.pid, 777);

    const formatted = formatDoctorReport(runningReport);
    assert.match(formatted, /\[ok\] Node\.js v26\.2\.0/);
    assert.match(formatted, /\[warn\] Crash log: 1 recent crash/);
    assert.match(formatted, /\[auth\] Provider "openai" is not authenticated/);

    process.exitCode = undefined;
    const oldNodeReport = await printDoctor(env, { nodeVersion: "v24.14.0", getStatus: stopped });
    assert.equal(oldNodeReport.node.ok, false);
    assert.equal(oldNodeReport.ok, false);
    assert.equal(process.exitCode, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("update supports semver comparison, npm mode (--check and install + no-open restart), and git mode", async (t) => {
  t.mock.method(console, "log", () => {});
  const winCmd = resolveUpdateCommand("npm", ["install", "-g", "@astralyn/eevee"], "win32", {
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
  });
  assert.equal(winCmd.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(winCmd.args.join(" "), "/d /c npm install -g @astralyn/eevee");
  const linuxCmd = resolveUpdateCommand("npm", ["install", "-g", "@astralyn/eevee"], "linux", {});
  assert.equal(linuxCmd.file, "npm");
  assert.deepEqual(linuxCmd.args, ["install", "-g", "@astralyn/eevee"]);
  assert.equal(compareVersions("0.0.1", "0.0.2"), -1);
  assert.equal(compareVersions("0.10.0", "0.2.0"), 1);
  assert.equal(compareVersions("1.0.0-alpha.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);

  const nonGitDir = await mkdtemp(join(tmpdir(), "eevee-update-npm-"));
  const gitDir = await mkdtemp(join(tmpdir(), "eevee-update-git-"));
  await mkdir(join(gitDir, ".git"));
  try {
    const checkResult = await update({
      check: true,
      repoRoot: nonGitDir,
      currentVersion: "0.0.1",
      fetch: async () => Response.json({ version: "0.0.2" }),
    });
    assert.equal(checkResult.mode, "npm");
    if (checkResult.mode === "npm") {
      assert.equal(checkResult.checkedOnly, true);
      assert.equal(checkResult.updateAvailable, true);
      assert.equal(checkResult.updated, false);
    }

    const upToDateHarness = updateHarness(321, 654);
    const upToDate = await update({
      repoRoot: nonGitDir,
      currentVersion: "0.0.2",
      fetch: async () => Response.json({ version: "0.0.2" }),
      ...upToDateHarness.options,
    });
    assert.deepEqual(upToDateHarness.commands, []);
    assert.equal(upToDate.updated, false);

    const npmHarness = updateHarness(321, 654);
    const npmUpdated = await update({
      repoRoot: nonGitDir,
      currentVersion: "0.0.1",
      fetch: async () => Response.json({ version: "0.1.0" }),
      ...npmHarness.options,
    });
    assert.deepEqual(npmHarness.commands, [
      `npm install -g ${NPM_PACKAGE_NAME}@latest --ignore-scripts`,
    ]);
    assert.deepEqual(npmHarness.restarts, [{ open: false }]);
    assert.equal(npmUpdated.updated, true);
    assert.equal(npmUpdated.restarted, true);

    const gitCheck = await update({
      check: true,
      repoRoot: gitDir,
      currentVersion: "0.0.1",
    });
    assert.equal(gitCheck.mode, "git");
    assert.equal(gitCheck.checkedOnly, true);
    assert.equal(gitCheck.updated, false);

    const gitHarness = updateHarness(111, 222);
    const gitUpdated = await update({
      repoRoot: gitDir,
      currentVersion: "0.0.1",
      ...gitHarness.options,
    });
    assert.deepEqual(gitHarness.commands, ["npm ci --ignore-scripts", "npm run build"]);
    assert.deepEqual(gitHarness.restarts, [{ open: false }]);
    assert.equal(gitUpdated.mode, "git");
    assert.equal(gitUpdated.updated, true);
    assert.equal(gitUpdated.restarted, true);
  } finally {
    await rm(nonGitDir, { recursive: true, force: true });
    await rm(gitDir, { recursive: true, force: true });
  }
});

test("extractStartupFailureDetail and startEngine startup failure surfacing", async () => {
  const root = await mkdtemp(join(tmpdir(), "eevee-start-fail-"));
  assert.equal(extractStartupFailureDetail("   \n\n"), undefined);
  assert.equal(
    extractStartupFailureDetail("listen EADDRINUSE: address already in use 127.0.0.1:4173\n"),
    "listen EADDRINUSE: address already in use 127.0.0.1:4173",
  );
  assert.equal(
    extractStartupFailureDetail("Error: boom\n    at foo (a.ts:1:1)\n    at bar (b.ts:2:2)\n"),
    "Error: boom",
  );
  const longLine = "x".repeat(300);
  const truncated = extractStartupFailureDetail(longLine);
  assert.equal(truncated?.length, 240);
  assert.ok(truncated?.endsWith("..."));
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const address = blocker.address();
  assert.ok(address && typeof address !== "string");
  const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  try {
    const failure = await startEngine(entry, { EEVEE_HOME: root }, address.port, {
      open: false,
    }).catch((e: unknown) => e);
    assert.ok(failure instanceof Error);
    assert.match(failure.message, /EADDRINUSE/);
    assert.match(failure.message, /daemon\.log/);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("crash history expires after seven days, keeps five entries, and reports them once", async () => {
  const root = await mkdtemp(join(tmpdir(), "eevee-crashes-"));
  try {
    const start = 10 * 24 * 60 * 60 * 1000;
    for (let offset = 0; offset < 6; offset++) {
      recordCrash(root, offset === 5 ? "unhandledRejection" : "uncaughtException", start + offset);
    }
    const crashes = takeCrashNotices(root, start + 6);
    assert.equal(crashes.map(({ at }) => at - start).join(","), "1,2,3,4,5");
    assert.equal(crashes.at(-1)?.kind, "unhandledRejection");
    assert.deepEqual(takeCrashNotices(root, start + 6), []);
    recordCrash(root, "uncaughtException", start + 7);
    assert.deepEqual(takeCrashNotices(root, start + 7 + 7 * 24 * 60 * 60 * 1000), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
