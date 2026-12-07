import { spawn } from "node:child_process";
import { sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

const MAX_NATIVE_BYTES = 16 * 1024 * 1024;

export async function nativeSearch(
  env: ExecutionEnv,
  cwd: string,
  command: "rg" | "fd",
  args: readonly string[],
  accept: (path: string) => boolean,
  maxResults: number,
  context: Context,
): Promise<{ paths: string[]; truncated: boolean } | undefined> {
  if (!(env instanceof NodeExecutionEnv)) return undefined;
  const signal = context.abortSignal;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      signal,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const paths: string[] = [];
    let tail = "";
    let total = 0;
    let truncated = false;
    let failed = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (truncated) return;
      total += Buffer.byteLength(chunk);
      const parts = (tail + chunk).split("\0");
      tail = parts.pop() ?? "";
      for (const part of parts) {
        const relative = (sep === "\\" ? part.replaceAll("\\", "/") : part)
          .replace(/^\.\//, "")
          .replace(/\/$/, "");
        if (relative === "" || !accept(relative)) continue;
        if (paths.length >= maxResults) {
          truncated = true;
          break;
        }
        paths.push(relative);
      }
      if (total > MAX_NATIVE_BYTES) truncated = true;
      if (truncated) child.kill();
    });
    child.on("error", () => {
      failed = true;
    });
    child.on("close", (code) => {
      if (signal?.aborted) {
        reject(signal.reason);
      } else if (failed || (!truncated && code !== 0 && !(command === "rg" && code === 1))) {
        resolve(undefined);
      } else {
        resolve({ paths: paths.sort(), truncated });
      }
    });
  });
}
