import { type ChildProcess, execFile } from "node:child_process";
import { join } from "node:path";

const TASKKILL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");

export const PROCESS_TREE_SPAWN_OPTIONS = {
  detached: process.platform !== "win32",
  windowsHide: true,
} as const;

export function terminateProcessTree(child: ChildProcess): Promise<void> {
  const { pid } = child;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    execFile(TASKKILL, ["/F", "/T", "/PID", String(pid)], { windowsHide: true }, (error) => {
      if (error) child.kill();
      resolve();
    });
  });
}
