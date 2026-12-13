import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ExecutionError, err, ok } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { startCommand } from "../src/extensions/tasks/runner.ts";
import { errorCode } from "../src/shared/guards.ts";
import { normalizeCommandForEnv } from "../src/shell/env.ts";
import {
  createManagedExecutionEnv,
  createMountLoader,
  isLegacyWslBashPath,
  normalizePosixBashCommand,
  POWERSHELL_UTF8_PREAMBLE,
  parseMounts,
  resolvePowerShell,
  resolveWindowsBash,
  rewriteDrivePath,
  rewriteMsysPath,
  WINDOWS_POWERSHELL_EXIT_SUFFIX,
} from "../src/shell/index.ts";
import { withWindowsJob } from "../src/shell/windows-job.ts";
import { waitFor, withTempDir } from "./harness.ts";

test("normalizePosixBashCommand rewrites unquoted nul redirections on win32", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["echo hi >nul", "echo hi >/dev/null"],
    ["echo hi > nul", "echo hi > /dev/null"],
    ["cmd 2>nul", "cmd 2>/dev/null"],
    ["cmd 2> NUL", "cmd 2> /dev/null"],
    ["cmd 2>>nul", "cmd 2>>/dev/null"],
    ["cmd 2>>  NUL", "cmd 2>>  /dev/null"],
    ["cmd &>nul", "cmd &>/dev/null"],
    ["cmd &>>nul", "cmd &>>/dev/null"],
    ["cmd 1>|Nul", "cmd 1>|/dev/null"],
    ["cat <nul", "cat </dev/null"],
    ["cat <>nul", "cat <>/dev/null"],
    ["cmd >&nul", "cmd >&/dev/null"],
    ["cmd 2>nul; echo ok", "cmd 2>/dev/null; echo ok"],
    ["cmd 2>nul&& echo ok", "cmd 2>/dev/null&& echo ok"],
    ["cmd 2>nul| cat", "cmd 2>/dev/null| cat"],
    ["(cmd 2>nul)", "(cmd 2>/dev/null)"],
    ["cmd 2>nul\necho ok", "cmd 2>/dev/null\necho ok"],
    ["cmd 2>nul\r\necho ok", "cmd 2>/dev/null\r\necho ok"],
    ["cmd 2>nul#comment", "cmd 2>/dev/null#comment"],
    ['echo "$(cmd 2>nul)"', 'echo "$(cmd 2>/dev/null)"'],
    ["echo foo#bar >nul", "echo foo#bar >/dev/null"],
  ];
  for (const [input, expected] of cases) {
    const res = normalizePosixBashCommand(input, "win32");
    assert.equal(res.command, expected, `input: ${input}`);
    assert.equal(res.rewrittenNul, true, `input: ${input}`);
    const second = normalizePosixBashCommand(res.command, "win32");
    assert.equal(second.command, res.command, `idempotent: ${input}`);
    assert.equal(second.rewrittenNul, false, `idempotent: ${input}`);
  }
});

test("normalizePosixBashCommand preserves quotes, escapes, comments, heredocs, and non-nul words", () => {
  const unchangedCases = [
    'echo "2>nul crashes"',
    'echo "foo > nul"',
    "echo '2>nul'",
    "echo $'2>nul'",
    "echo $'foo\\' 2>nul'",
    "echo \\$'2>nul'",
    "printf 2\\>nul",
    "echo \\>nul",
    "echo 2>\\nul",
    'echo 2>"nul"',
    "echo 2>'nul'",
    "echo ok # 2>nul",
    "echo ok;# >nul",
    "echo >nullable",
    "echo >null",
    "echo >nul.txt",
    "echo >nul_1",
    "echo >nul-x",
    "echo >nul/sub",
    'echo >nul"x"',
    "cmd 2>&1",
    "cat <<<nul",
    'echo "$(echo "2>nul")"',
    "cat <<EOF\n2>nul\nEOF",
    "cat <<'EOF'\n2>nul\nEOF",
    'cat <<"EOF"\n2>nul\nEOF',
    "cat <<-EOF\n\t2>nul\n\tEOF",
    "cat <<EOF\r\n2>nul\r\nEOF",
  ];
  for (const input of unchangedCases) {
    const res = normalizePosixBashCommand(input, "win32");
    assert.equal(res.command, input, `input: ${input}`);
    assert.equal(res.rewrittenNul, false, `input: ${input}`);
  }
  const heredoc = "cat <<EOF 2>nul\n2>nul\nEOF\necho done >nul";
  assert.equal(
    normalizePosixBashCommand(heredoc, "win32").command,
    "cat <<EOF 2>/dev/null\n2>nul\nEOF\necho done >/dev/null",
  );
  const multi = "cat <<A <<B 2>nul\n>nul\nA\n2>nul\nB";
  assert.equal(
    normalizePosixBashCommand(multi, "win32").command,
    "cat <<A <<B 2>/dev/null\n>nul\nA\n2>nul\nB",
  );
  for (const platform of ["linux", "darwin"] as const) {
    const res = normalizePosixBashCommand("cmd 2>nul", platform);
    assert.deepEqual([res.command, res.rewrittenNul], ["cmd 2>nul", false]);
  }
});

test("resolveWindowsBash table-driven discovery order and layouts", async () => {
  const pf = "C:\\Program Files";
  const pf86 = "C:\\Program Files (x86)";
  const cases: Array<{
    readonly name: string;
    readonly env: Record<string, string>;
    readonly existing: readonly string[];
    readonly shellPath?: string;
    readonly findOnPath?: string;
    readonly expected: string | undefined;
  }> = [
    {
      name: "explicit shellPath when it exists",
      env: {},
      existing: ["D:\\tools\\bash.exe"],
      shellPath: "D:\\tools\\bash.exe",
      findOnPath: "C:\\on-path\\bash.exe",
      expected: "D:\\tools\\bash.exe",
    },
    {
      name: "missing explicit shellPath stops without falling through",
      env: { ProgramFiles: pf },
      existing: [`${pf}\\Git\\bin\\bash.exe`],
      shellPath: "D:\\missing\\bash.exe",
      findOnPath: "C:\\on-path\\bash.exe",
      expected: undefined,
    },
    {
      name: "ProgramFiles Git bash beats ProgramFiles(x86) and PATH",
      env: { ProgramFiles: pf, "ProgramFiles(x86)": pf86 },
      existing: [`${pf}\\Git\\bin\\bash.exe`, `${pf86}\\Git\\bin\\bash.exe`],
      findOnPath: "C:\\on-path\\bash.exe",
      expected: `${pf}\\Git\\bin\\bash.exe`,
    },
    {
      name: "ProgramFiles(x86) fallback",
      env: { ProgramFiles: pf, "ProgramFiles(x86)": pf86 },
      existing: [`${pf86}\\Git\\bin\\bash.exe`],
      findOnPath: "C:\\on-path\\bash.exe",
      expected: `${pf86}\\Git\\bin\\bash.exe`,
    },
    {
      name: "PATH lookup when no Git bash exists",
      env: { ProgramFiles: pf },
      existing: [],
      findOnPath: "C:\\msys64\\usr\\bin\\bash.exe",
      expected: "C:\\msys64\\usr\\bin\\bash.exe",
    },
    { name: "undefined when no bash found", env: {}, existing: [], expected: undefined },
    {
      name: "PATH git.exe PortableGit layout beats ProgramFiles",
      env: { PATH: "D:\\PortableGit\\cmd", ProgramFiles: pf },
      existing: [
        "D:\\PortableGit\\cmd\\git.exe",
        "D:\\PortableGit\\bin\\bash.exe",
        `${pf}\\Git\\bin\\bash.exe`,
      ],
      expected: "D:\\PortableGit\\bin\\bash.exe",
    },
    {
      name: "../usr/bin/bash.exe layout",
      env: { PATH: "D:\\Git\\cmd" },
      existing: ["D:\\Git\\cmd\\git.exe", "D:\\Git\\usr\\bin\\bash.exe"],
      expected: "D:\\Git\\usr\\bin\\bash.exe",
    },
    {
      name: "ucrt64/bin/git.exe layout prefers bin over usr/bin",
      env: { PATH: "C:\\Git\\ucrt64\\bin" },
      existing: [
        "C:\\Git\\ucrt64\\bin\\git.exe",
        "C:\\Git\\bin\\bash.exe",
        "C:\\Git\\usr\\bin\\bash.exe",
      ],
      expected: "C:\\Git\\bin\\bash.exe",
    },
    {
      name: "bin/bash.exe layout beside root git.exe",
      env: { PATH: "D:\\ToolsGit" },
      existing: ["D:\\ToolsGit\\git.exe", "D:\\ToolsGit\\bin\\bash.exe"],
      expected: "D:\\ToolsGit\\bin\\bash.exe",
    },
    {
      name: "non-WSL bash.exe on PATH beats legacy WSL launcher",
      env: { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32;C:\\msys64\\usr\\bin" },
      existing: ["C:\\Windows\\System32\\bash.exe", "C:\\msys64\\usr\\bin\\bash.exe"],
      expected: "C:\\msys64\\usr\\bin\\bash.exe",
    },
    {
      name: "only WSL launcher on PATH",
      env: { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32" },
      existing: ["C:\\Windows\\System32\\bash.exe"],
      expected: "C:\\Windows\\System32\\bash.exe",
    },
  ];
  for (const entry of cases) {
    const existing = new Set(entry.existing);
    const found = await resolveWindowsBash({
      ...(entry.shellPath === undefined ? {} : { shellPath: entry.shellPath }),
      env: entry.env,
      pathExists: async (path) => existing.has(path),
      ...(entry.findOnPath === undefined ? {} : { findOnPath: async () => entry.findOnPath }),
    });
    assert.equal(found, entry.expected, entry.name);
  }
});

test("isLegacyWslBashPath matches launchers and System32 bash with SystemRoot rules", () => {
  const cases: Array<readonly [string, string | undefined, boolean]> = [
    ["wsl.exe", undefined, true],
    ["C:\\Windows\\System32\\wsl.exe", undefined, true],
    ["C:/Windows/System32/WSL.EXE", undefined, true],
    ["C:\\tools\\bashwsl.exe", undefined, false],
    ["C:\\Program Files\\Git\\bin\\bash.exe", undefined, false],
    ["C:\\Windows\\System32\\bash.exe", "C:\\Windows", true],
    ["c:\\windows\\sysnative\\bash.exe", "C:\\WINDOWS", true],
    ["D:\\Windows\\System32\\bash.exe", "C:\\Windows", false],
    ["C:\\Windows\\System32\\bash.exe", "D:\\Windows", false],
    ["C:\\Windows\\System32\\bash.exe", undefined, true],
    ["D:\\Windows\\SysNative\\bash.exe", undefined, true],
    ["E:\\Windows\\System32\\bash.exe", "", true],
    ["C:\\Windows\\System32\\bash.exe", "system32", true],
    ["C:\\Git\\bin\\bash.exe", undefined, false],
    ["C:\\Windows\\System32\\bash.com", undefined, false],
  ];
  for (const [path, systemRoot, expected] of cases) {
    assert.equal(isLegacyWslBashPath(path, systemRoot), expected, `${path} @ ${systemRoot}`);
  }
});

test("resolvePowerShell prefers pwsh over Windows PowerShell and builds args properly", async () => {
  const both = new Set([
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  ]);
  const pwsh = await resolvePowerShell({
    platform: "win32",
    env: { ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" },
    pathExists: async (p) => both.has(p),
  });
  assert.ok(pwsh);
  assert.equal(pwsh.executable, "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  assert.equal(pwsh.kind, "pwsh");
  assert.deepEqual(pwsh.buildArgs("Write-Output ok"), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `${POWERSHELL_UTF8_PREAMBLE}Write-Output ok`,
  ]);

  const winPs = await resolvePowerShell({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows" },
    pathExists: async (p) => p === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  });
  assert.ok(winPs);
  assert.equal(winPs.kind, "windows-powershell");
  assert.equal(
    winPs.buildArgs("git status").at(-1),
    `${POWERSHELL_UTF8_PREAMBLE}git status${WINDOWS_POWERSHELL_EXIT_SUFFIX}`,
  );
  assert.equal(winPs.buildArgs("echo hi `").at(-1), `${POWERSHELL_UTF8_PREAMBLE}echo hi \``);

  const posixPwsh = await resolvePowerShell({
    platform: "linux",
    env: { PATH: "/usr/local/bin" },
    pathExists: async (p) => p === "/usr/local/bin/pwsh",
  });
  assert.ok(posixPwsh);
  assert.equal(posixPwsh.kind, "pwsh");
  assert.deepEqual(posixPwsh.buildArgs("echo 1"), [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `${POWERSHELL_UTF8_PREAMBLE}echo 1`,
  ]);
});

test("parseMounts and MSYS rewrites prefer mount table and drive letters", () => {
  const mounts = parseMounts(
    [
      "C:\\Program Files\\Git on / type ntfs (binary,noacl,auto)",
      "C:\\Users\\x\\AppData\\Local\\Temp on /tmp type ntfs (binary,noacl,auto)",
      "usr on /usr type ntfs (binary,noacl,auto)",
      "C:\\ on /c type ntfs (binary,posix=0,user)",
      "",
    ].join("\n"),
  );
  assert.equal(mounts.length, 3);
  assert.equal(mounts[0]?.point, "/tmp");
  assert.ok(mounts.find((m) => m.point === "/")?.target.startsWith("C:"));
  assert.equal(
    mounts.some((m) => m.point === "/usr" && m.target === "usr"),
    false,
  );

  assert.equal(rewriteDrivePath("/c/Users/x"), "C:\\Users\\x");
  assert.equal(rewriteDrivePath("/d"), "D:\\");
  assert.equal(rewriteDrivePath("/tmp/x"), undefined);
  assert.equal(rewriteDrivePath("relative"), undefined);

  const tempMounts = parseMounts("C:\\Temp on /tmp type ntfs (binary)\n");
  assert.equal(rewriteMsysPath("/tmp/a.txt", tempMounts), "C:\\Temp\\a.txt");
  assert.equal(rewriteMsysPath("/c/Users/x", tempMounts), "C:\\Users\\x");
  assert.equal(rewriteMsysPath("C:/already", tempMounts), "C:/already");
  assert.equal(rewriteMsysPath("/d/work/a.txt", mounts), "D:\\work\\a.txt");
  assert.equal(rewriteMsysPath("/tmp/a.txt", mounts), "C:\\Users\\x\\AppData\\Local\\Temp\\a.txt");
  const rootOnly = parseMounts("C:\\Program Files\\Git on / type ntfs (binary)\n");
  assert.equal(rewriteMsysPath("/tmp/a.txt", rootOnly), "C:\\Program Files\\Git\\tmp\\a.txt");
  for (const path of [
    "/c/work/My File.ts",
    "/cygdrive/c/work/My File.ts",
    "/mnt/C/work/My File.ts",
  ]) {
    assert.equal(rewriteMsysPath(path, rootOnly), "C:\\work\\My File.ts");
  }
  assert.equal(rewriteMsysPath("/mnt/d", []), "D:\\");
  assert.equal(rewriteMsysPath("//host/share/file", rootOnly), "//host/share/file");
});

test("mount loader reads the mount table, skips WSL probe, and falls back to drive letters", async () => {
  await withTempDir(async (dir) => {
    const scriptPath = join(dir, "fake-bash.cjs");
    await writeFile(
      scriptPath,
      `process.stdout.write(${JSON.stringify("D:\\fakebash on / type ntfs (binary,noacl,auto)\n")});\n`,
    );
    const mounts = await createMountLoader({
      shellPath: process.execPath,
      shellArgs: [scriptPath],
      env: {},
    })();
    assert.equal(rewriteMsysPath("/usr/bin/x.txt", mounts), "D:\\fakebash\\usr\\bin\\x.txt");
  });

  const wslMounts = await createMountLoader({
    env: { SystemRoot: "C:\\Windows" },
    pathExists: async () => true,
    findOnPath: async () => "C:\\Windows\\System32\\bash.exe",
  })();
  assert.deepEqual(wslMounts, []);
  assert.equal(rewriteMsysPath("/usr/bin/x.txt", wslMounts), "/usr/bin/x.txt");
  assert.equal(rewriteMsysPath("/c/Users/x", wslMounts), "C:\\Users\\x");

  const noBashMounts = await createMountLoader({
    env: {},
    pathExists: async () => false,
    findOnPath: async () => undefined,
  })();
  assert.deepEqual(noBashMounts, []);
  assert.equal(rewriteMsysPath("/e/work", noBashMounts), "E:\\work");

  const resolved = await createMountLoader({
    resolveShell: async () => undefined,
  })();
  assert.deepEqual(resolved, []);
});

test("createManagedExecutionEnv executes commands with unified shell discovery without creating nul", async () => {
  await withTempDir(async (dir) => {
    const env = createManagedExecutionEnv({ cwd: dir });
    const chunks: string[] = [];
    const result = await env.exec(
      `echo "2>nul literal" && echo suppressed 2>${process.platform === "win32" ? "nul" : "/dev/null"}`,
      { onOutput: (text) => chunks.push(text) },
      BACKGROUND_CONTEXT,
    );
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.exitCode, 0);
    assert.ok(chunks.join("").includes("2>nul literal"));
    assert.deepEqual(await readdir(dir), []);
    await env.cleanup(BACKGROUND_CONTEXT);
  });
});

for (const [name, command, code, output] of [
  ["newline-only separator", "true\nfalse", 1, ""],
  ["long quoted script", `echo START; # ${"x".repeat(12000)}\necho DONE`, 0, "START\nDONE\n"],
] as const) {
  test(`managed Bash runs the entire script: ${name}`, async () => {
    await withTempDir(async (dir) => {
      const env = createManagedExecutionEnv({ cwd: dir });
      try {
        const task = startCommand(env, { command, timeoutSeconds: 10 });
        assert.deepEqual(await task.done, { kind: "exit", exitCode: code });
        assert.equal(task.output().text.replaceAll("\r\n", "\n"), output);
      } finally {
        await env.cleanup(BACKGROUND_CONTEXT);
      }
    });
  });
}

test("cancelling a Windows shell stops a leaf whose launcher exited, not the other command", {
  skip: process.platform !== "win32",
}, async () => {
  await withTempDir(async (dir) => {
    const env = createManagedExecutionEnv({ cwd: dir });
    await writeFile(
      join(dir, "launcher.cjs"),
      `const { spawn } = require("node:child_process");
const leaf = spawn(process.execPath, ["-e", "setTimeout(() => {}, 7000)"], {
  cwd: require("node:os").tmpdir(),
  stdio: "ignore",
  detached: true,
  windowsHide: true,
});
console.log("leaf:" + leaf.pid);
leaf.unref();
`,
    );
    const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
    const command = `${node} launcher.cjs && ${node} -e 'console.log("holding");setTimeout(()=>{},7000)'`;
    const start = () => startCommand(env, { command, timeoutSeconds: 10 });
    const first = start();
    const other = start();
    function leafPid(task: ReturnType<typeof start>) {
      const pid = Number(/leaf:(\d+)/.exec(task.output().text)?.[1]);
      assert.ok(Number.isSafeInteger(pid) && pid > 0, task.output().text);
      return pid;
    }
    function alive(pid: number) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (errorCode(error) === "ESRCH") return false;
        throw error;
      }
    }
    try {
      await waitFor(
        () => [first, other].every((task) => task.output().text.includes("holding")),
        "both intermediate launchers to exit",
        5000,
      );
      const stopped = leafPid(first);
      const sibling = leafPid(other);
      assert.ok(alive(stopped) && alive(sibling));
      first.kill("user");
      assert.deepEqual(await first.done, { kind: "error", code: "aborted", message: "aborted" });
      await waitFor(() => !alive(stopped), "cancelled command to release its orphaned leaf", 1000);
      assert.equal(other.settled, false);
      assert.equal(alive(sibling), true);
      other.kill("user");
      await other.done;
      await waitFor(() => !alive(sibling), "second leaf to exit", 1000);
    } finally {
      for (const task of [first, other]) if (!task.settled) task.kill("user");
      await Promise.all([first.done, other.done]);
      await env.cleanup(BACKGROUND_CONTEXT);
    }
  });
});

test("Windows job cleanup lets the executor finish stopping its own shell", {
  skip: process.platform !== "win32",
}, async () => {
  const stop = new AbortController();
  const result = await withWindowsJob(process.execPath, stop.signal, async () => {
    const child = spawn(
      process.execPath,
      ["-e", 'process.stdin.on("end",()=>{process.exitCode=23}); process.stdin.resume()'],
      { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 5000 },
    );
    const closed = once(child, "close");
    await once(child, "spawn");
    stop.abort();
    child.stdin.end();
    const [exitCode] = await closed;
    assert.equal(exitCode, 23, "the shell handles shutdown before the job reaps descendants");
    return err(new ExecutionError("aborted", "aborted"));
  });
  assert.ok(!result.ok && result.error.code === "aborted");
});

test("ManagedExecutionEnv and startCommand normalize win32 strings once and leave argv and POSIX untouched", async () => {
  await withTempDir(async (dir) => {
    const recorded: Array<string | readonly string[]> = [];
    const fakeInner = new NodeExecutionEnv({ cwd: dir });
    fakeInner.exec = async (command) => {
      recorded.push(command);
      return ok({ exitCode: 0 });
    };
    const winEnv = createManagedExecutionEnv({ cwd: dir, platform: "win32", execEnv: fakeInner });
    assert.ok(winEnv instanceof NodeExecutionEnv);
    assert.equal(winEnv.platform, "win32");
    await winEnv.exec("echo hi 2>nul", undefined, BACKGROUND_CONTEXT);
    await winEnv.exec(["pwsh", "-Command", "echo 2>nul"], undefined, BACKGROUND_CONTEXT);
    await winEnv.exec("echo a 2>/dev/null", undefined, BACKGROUND_CONTEXT);
    assert.deepEqual(recorded, [
      "echo hi 2>/dev/null",
      ["pwsh", "-Command", "echo 2>nul"],
      "echo a 2>/dev/null",
    ]);

    const linuxRecorded: Array<string | readonly string[]> = [];
    const linuxInner = new NodeExecutionEnv({ cwd: dir });
    linuxInner.exec = async (command) => {
      linuxRecorded.push(command);
      return ok({ exitCode: 0 });
    };
    const linuxEnv = createManagedExecutionEnv({
      cwd: dir,
      platform: "linux",
      execEnv: linuxInner,
    });
    assert.equal(linuxEnv.platform, "linux");
    await linuxEnv.exec("echo hi 2>nul", undefined, BACKGROUND_CONTEXT);
    assert.deepEqual(linuxRecorded, ["echo hi 2>nul"]);
    assert.equal(
      createManagedExecutionEnv({ cwd: dir, execEnv: linuxInner }).platform,
      process.platform,
    );
    assert.deepEqual(normalizeCommandForEnv(winEnv, "echo hi 2>nul"), {
      command: "echo hi 2>/dev/null",
      rewrittenNul: true,
    });
    assert.deepEqual(normalizeCommandForEnv(linuxEnv, "echo hi 2>nul"), {
      command: "echo hi 2>nul",
      rewrittenNul: false,
    });

    const executed: string[] = [];
    const directEnv = new NodeExecutionEnv({ cwd: dir });
    directEnv.exec = async (command) => {
      executed.push(typeof command === "string" ? command : command.join(" "));
      return ok({ exitCode: 0 });
    };
    const running = startCommand(directEnv, {
      command: 'echo "2>nul" && cmd 2>nul',
      platform: "win32",
    });
    assert.deepEqual(await running.done, { kind: "exit", exitCode: 0 });
    assert.equal(running.command, 'echo "2>nul" && cmd 2>nul');
    assert.equal(running.rewrittenNul, true);
    assert.deepEqual(executed, ['echo "2>nul" && cmd 2>/dev/null']);

    recorded.length = 0;
    const managedRunning = startCommand(winEnv, { command: "echo hi 2>nul" });
    assert.deepEqual(await managedRunning.done, { kind: "exit", exitCode: 0 });
    assert.equal(managedRunning.command, "echo hi 2>nul");
    assert.equal(managedRunning.rewrittenNul, true);
    assert.deepEqual(recorded, ["echo hi 2>/dev/null"]);
  });
});
