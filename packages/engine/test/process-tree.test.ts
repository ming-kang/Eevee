import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { terminateProcessTree } from "../src/process-tree.ts";

// On Windows the worker is detached to escape libuv's kill-on-close job, as Git for Windows'
// cmd\git.exe launcher does not tie the real git.exe to its own lifetime.
const launcherScript = `
const { spawn } = require("node:child_process");
const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "inherit",
  detached: process.platform === "win32",
  windowsHide: true,
});
console.log(worker.pid);
setInterval(() => {}, 1000);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("terminateProcessTree stops a launcher together with the worker it started", async () => {
  const launcher = spawn(process.execPath, ["-e", launcherScript], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const [firstLine] = await once(launcher.stdout.setEncoding("utf8"), "data");
  const workerPid = Number(String(firstLine).trim());
  try {
    assert.ok(isAlive(workerPid));
    const closed = once(launcher, "close").then(() => "closed");
    await terminateProcessTree(launcher);
    assert.equal(
      await Promise.race([closed, delay(5_000, "worker still holds the pipe", { ref: false })]),
      "closed",
    );
    assert.equal(isAlive(workerPid), false);
  } finally {
    if (isAlive(workerPid)) process.kill(workerPid);
    launcher.stdout.destroy();
  }
});

test("terminateProcessTree resolves for a process that already exited", async () => {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  await once(child, "close");
  await terminateProcessTree(child);
});
