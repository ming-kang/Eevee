import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import type { Shell } from "@earendil-works/pi-durable/env";
import type { Job } from "@seydx/win-job";
import { isRecord } from "../shared/guards.ts";

type Launch = { program: string; attach?: (child: ChildProcess) => void };

const launches = new AsyncLocalStorage<Launch>();
let binding: Promise<typeof Job | undefined> | undefined;

async function loadJob(): Promise<typeof Job | undefined> {
  const native = await import("@seydx/win-job").catch(() => undefined);
  if (!native?.supported) return undefined;
  // Pi's Shell.exec does not expose the process it spawns.
  channel("child_process").subscribe((message) => {
    const launch = launches.getStore();
    if (!launch?.attach || !isRecord(message) || !(message.process instanceof ChildProcess)) return;
    const child = message.process;
    child.once("spawn", () => {
      if (child.spawnfile !== launch.program) return;
      const attach = launch.attach;
      delete launch.attach;
      attach?.(child);
    });
  });
  return native.Job;
}

export async function withWindowsJob(
  program: string,
  signal: AbortSignal | undefined,
  execute: () => ReturnType<Shell["exec"]>,
): ReturnType<Shell["exec"]> {
  binding ??= loadJob();
  const WindowsJob = await binding;
  if (!WindowsJob || signal?.aborted) return execute();
  let job: Job | undefined;
  const terminate = () => {
    try {
      job?.terminate();
    } catch {}
  };
  const launch: Launch = {
    program,
    attach: (child) => {
      if (child.pid === undefined) return;
      try {
        job = new WindowsJob({ killOnClose: false, allowBreakaway: false });
        job.assign(child.pid);
      } catch {
        return;
      }
      // Pi cancels with `taskkill /T /PID`, which needs the root process still alive.
      child.once("exit", () => {
        if (signal?.aborted) terminate();
        else signal?.addEventListener("abort", terminate, { once: true });
      });
    },
  };
  try {
    const result = await launches.run(launch, execute);
    if (!result.ok && !signal?.aborted) terminate();
    return result;
  } finally {
    delete launch.attach;
    signal?.removeEventListener("abort", terminate);
    job?.close();
  }
}
