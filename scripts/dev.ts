import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const nodeModulesDir = join(root, "node_modules");
const cliEntry = join(root, "apps", "cli", "src", "index.ts");
const webDir = join(root, "apps", "web");
const webDistIndex = join(webDir, "dist", "index.html");
const viteBin = join(root, "node_modules", "vite", "bin", "vite.js");
const DEFAULT_PORT = 13300;
const START_FLAGS = new Set(["--foreground", "--port", "--no-open", "--open"]);
const IGNORED_DIRS = new Set(["node_modules", "dist", ".git"]);
const WEB_INPUT_PATHS = [
  join(webDir, "index.html"),
  join(webDir, "package.json"),
  join(webDir, "vite.config.ts"),
  join(webDir, "src"),
  join(root, "packages", "protocol", "src"),
];

export type PortSpec =
  | { readonly kind: "default"; readonly port: number }
  | { readonly kind: "explicit"; readonly port: number }
  | { readonly kind: "invalid" };

export type StartPortDeps = {
  readonly isPortAvailable: (port: number) => Promise<boolean>;
  readonly findAvailablePort: (startPort: number) => Promise<number>;
  readonly describePortOccupant: (port: number) => Promise<string>;
  readonly log: (message: string) => void;
};

type RunningEngine = {
  readonly pid: number;
  readonly url: string;
};

export function hasHelpOrVersionFlag(args: readonly string[]): boolean {
  return (
    args[0] === "help" || args.some((arg) => ["-h", "--help", "-V", "--version"].includes(arg))
  );
}

function isStartFlag(arg: string): boolean {
  return START_FLAGS.has(arg) || arg.startsWith("--port=");
}

export function isStartInvocation(args: readonly string[]): boolean {
  if (hasHelpOrVersionFlag(args)) return false;
  const command = args[0];
  return command === undefined || command === "start" || isStartFlag(command);
}

export function requiresWebDist(args: readonly string[]): boolean {
  if (hasHelpOrVersionFlag(args)) return false;
  return args[0] === "restart" || isStartInvocation(args);
}

function parsePortValue(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : undefined;
}

export function parsePortSpec(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): PortSpec {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--port") {
      const port = parsePortValue(args[index + 1]);
      return port === undefined ? { kind: "invalid" } : { kind: "explicit", port };
    }
    if (arg?.startsWith("--port=")) {
      const port = parsePortValue(arg.slice("--port=".length));
      return port === undefined ? { kind: "invalid" } : { kind: "explicit", port };
    }
  }
  const envRaw = env.EEVEE_PORT?.trim();
  if (envRaw) {
    const port = parsePortValue(envRaw);
    return port === undefined ? { kind: "invalid" } : { kind: "explicit", port };
  }
  return { kind: "default", port: DEFAULT_PORT };
}

export function parseLogsArgs(args: readonly string[]): {
  readonly follow: boolean;
  readonly lines: number;
} {
  let follow = false;
  let lines = 50;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-f" || arg === "--follow") {
      follow = true;
    } else if (arg === "-n" || arg === "--lines") {
      const raw = args[++index];
      const parsed = raw && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("Usage: evdev logs [-f|--follow] [-n|--lines <count>]");
      }
      lines = parsed;
    } else if (arg?.startsWith("--lines=")) {
      const raw = arg.slice("--lines=".length);
      const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("Usage: evdev logs [-f|--follow] [-n|--lines <count>]");
      }
      lines = parsed;
    } else {
      throw new Error(`Unknown option for logs: ${arg ?? ""}`);
    }
  }
  return { follow, lines };
}

function hasNewerFile(target: string, cutoffMs: number): boolean {
  if (!existsSync(target)) return false;
  const info = statSync(target);
  if (info.isFile()) return info.mtimeMs > cutoffMs;
  if (!info.isDirectory()) return false;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const child = join(target, entry.name);
    if (entry.isDirectory()) {
      if (hasNewerFile(child, cutoffMs)) return true;
    } else if (
      entry.isFile() &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx") &&
      statSync(child).mtimeMs > cutoffMs
    ) {
      return true;
    }
  }
  return false;
}

export function checkWebDistStatus(
  distIndex: string,
  inputPaths: readonly string[],
): "missing" | "stale" | "fresh" {
  if (!existsSync(distIndex)) return "missing";
  const cutoffMs = statSync(distIndex).mtimeMs;
  for (const inputPath of inputPaths) {
    if (hasNewerFile(inputPath, cutoffMs)) return "stale";
  }
  return "fresh";
}

function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.EEVEE_HOME?.trim();
  return override ? resolve(override) : join(homedir(), ".eevee");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function probeLoopbackHealth(port: number): Promise<{ readonly pid: number } | undefined> {
  return new Promise((resolvePromise) => {
    const req = httpGet(
      { hostname: "127.0.0.1", port, path: "/api/health", timeout: 400 },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolvePromise(undefined);
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body) as { ok?: unknown; pid?: unknown };
            if (parsed.ok === true && typeof parsed.pid === "number") {
              resolvePromise({ pid: parsed.pid });
            } else {
              resolvePromise(undefined);
            }
          } catch {
            resolvePromise(undefined);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolvePromise(undefined);
    });
    req.on("error", () => resolvePromise(undefined));
  });
}

export function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolvePromise(false));
    server.once("listening", () => {
      server.close(() => resolvePromise(true));
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true });
  });
}

export async function findAvailablePort(startPort: number, maxAttempts = 100): Promise<number> {
  for (let offset = 0; offset < maxAttempts; offset++) {
    const candidate = startPort + offset;
    if (candidate > 65535) break;
    if (await isPortAvailable(candidate)) return candidate;
  }
  throw new Error(`No available loopback port found starting at ${startPort}`);
}

async function describePortOccupant(port: number): Promise<string> {
  const health = await probeLoopbackHealth(port);
  return health
    ? `another Eevee Engine (pid ${health.pid}, different EEVEE_HOME)`
    : "another process";
}

async function readLiveEnginePid(dataDir: string): Promise<number | undefined> {
  try {
    const pid = Number(await readFile(join(dataDir, "engine.pid"), "utf8"));
    return Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function readRunningEngine(dataDir: string): Promise<RunningEngine | undefined> {
  const pid = await readLiveEnginePid(dataDir);
  if (pid === undefined) return undefined;
  try {
    const state = JSON.parse(await readFile(join(dataDir, "engine.json"), "utf8")) as {
      pid?: unknown;
      url?: unknown;
    };
    if (state.pid !== pid || typeof state.url !== "string") return undefined;
    const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(state.url);
    if (!match) return undefined;
    const health = await probeLoopbackHealth(Number(match[1]));
    return health?.pid === pid ? { pid, url: state.url } : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveStartPortArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  deps: StartPortDeps,
): Promise<string[]> {
  const spec = parsePortSpec(args, env);
  if (spec.kind === "invalid" || spec.port === 0) return [...args];
  if (await deps.isPortAvailable(spec.port)) return [...args];

  const occupant = await deps.describePortOccupant(spec.port);
  if (spec.kind === "explicit") {
    throw new Error(
      `Port ${spec.port} is already in use by ${occupant}. Stop that process or pass a different --port.`,
    );
  }

  const fallbackPort = await deps.findAvailablePort(spec.port + 1);
  deps.log(
    `Port ${spec.port} is in use by ${occupant}; starting on 127.0.0.1:${fallbackPort} instead.`,
  );
  return [...args, "--port", String(fallbackPort)];
}

async function prepareStartArgs(args: readonly string[], dataDir: string): Promise<string[]> {
  if (await readRunningEngine(dataDir)) return [...args];
  return resolveStartPortArgs(args, process.env, {
    isPortAvailable,
    findAvailablePort,
    describePortOccupant,
    log: (message) => console.log(message),
  });
}

function ensureDependencies(): void {
  if (!existsSync(nodeModulesDir)) {
    throw new Error(
      `Eevee dependencies are missing. Run 'npm install --ignore-scripts' in ${root}.`,
    );
  }
}

function buildWeb(): void {
  ensureDependencies();
  if (!existsSync(viteBin)) {
    throw new Error(`Vite is missing: ${viteBin}. Run 'npm install --ignore-scripts' in ${root}.`);
  }
  const result = spawnSync(process.execPath, [viteBin, "build"], { cwd: webDir, stdio: "inherit" });
  if (result.status !== 0) throw new Error("Web UI build failed");
}

function ensureWebDist(): void {
  const status = checkWebDistStatus(webDistIndex, WEB_INPUT_PATHS);
  if (status === "fresh") return;
  console.log(
    status === "missing"
      ? "Web UI not built yet; building apps/web..."
      : "Web UI sources changed; rebuilding apps/web...",
  );
  buildWeb();
}

function runChild(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
    });
    const onSigint = () => {
      if (process.platform !== "win32") child.kill("SIGINT");
    };
    const onSigterm = () => {
      child.kill("SIGTERM");
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    const cleanup = () => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    };
    child.on("error", () => {
      cleanup();
      resolvePromise(1);
    });
    child.on("exit", (code, signal) => {
      cleanup();
      resolvePromise(signal ? 1 : (code ?? 1));
    });
  });
}

function runCli(args: readonly string[]): Promise<number> {
  ensureDependencies();
  return runChild(process.execPath, ["--conditions=eevee-source", cliEntry, ...args]);
}

async function runRestart(rest: readonly string[], dataDir: string): Promise<number> {
  if (hasHelpOrVersionFlag(rest)) {
    console.log("Usage: evdev restart [--foreground] [--port <port>] [--no-open]");
    console.log("Stop the running Engine (if any), rebuild stale Web UI assets, and start fresh.");
    return 0;
  }
  ensureWebDist();
  if ((await readLiveEnginePid(dataDir)) !== undefined) {
    const stopCode = await runCli(["stop"]);
    if (stopCode !== 0) return stopCode;
  }
  const startArgs = await prepareStartArgs(["start", ...rest], dataDir);
  return runCli(startArgs);
}

async function runWeb(viteArgs: readonly string[], dataDir: string): Promise<number> {
  if (hasHelpOrVersionFlag(viteArgs)) {
    console.log("Usage: evdev web [vite options...]");
    console.log("Ensure the local Engine is running and start the Vite HMR dev server.");
    return 0;
  }
  ensureDependencies();
  if (!existsSync(viteBin)) {
    throw new Error(`Vite is missing: ${viteBin}. Run 'npm install --ignore-scripts' in ${root}.`);
  }
  let running = await readRunningEngine(dataDir);
  if (!running) {
    const startArgs = await prepareStartArgs(["start", "--no-open"], dataDir);
    const code = await runCli(startArgs);
    if (code !== 0) return code;
    running = await readRunningEngine(dataDir);
    if (!running) {
      throw new Error(
        `Engine started without reporting its URL in ${join(dataDir, "engine.json")}`,
      );
    }
  }
  console.log(`Web UI HMR proxying /api -> ${running.url}`);
  return runChild(process.execPath, [viteBin, ...viteArgs], {
    cwd: webDir,
    env: { ...process.env, EEVEE_ENGINE_URL: running.url },
  });
}

async function runLogs(rest: readonly string[], dataDir: string): Promise<number> {
  if (hasHelpOrVersionFlag(rest)) {
    console.log("Usage: evdev logs [-f|--follow] [-n|--lines <count>]");
    console.log("Show or follow the local Engine daemon.log.");
    return 0;
  }
  const { follow, lines } = parseLogsArgs(rest);
  const logFile = join(dataDir, "daemon.log");
  let offset = 0;

  if (existsSync(logFile)) {
    const content = await readFile(logFile, "utf8");
    offset = Buffer.byteLength(content, "utf8");
    const allLines = content.split(/\r?\n/);
    if (allLines.at(-1) === "") allLines.pop();
    const tail = allLines.slice(-lines);
    if (tail.length > 0) process.stdout.write(`${tail.join("\n")}\n`);
  } else if (!follow) {
    console.log(`No daemon log yet: ${logFile}`);
    return 0;
  } else {
    console.log(`Waiting for ${logFile}...`);
  }

  if (!follow) return 0;

  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    while (!stopped) {
      await delay(250);
      if (stopped) break;
      try {
        const { size } = await stat(logFile);
        if (size < offset) offset = 0;
        if (size > offset) {
          const handle = await open(logFile, "r");
          try {
            const length = size - offset;
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buffer, 0, length, offset);
            offset += bytesRead;
            process.stdout.write(buffer.subarray(0, bytesRead));
          } finally {
            await handle.close();
          }
        }
      } catch {}
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  return 0;
}

function printDevHints(): void {
  console.log(`\nDevelopment source: ${root}`);
  console.log("  (no arguments)    auto-build stale Web UI, start Engine, and open Web UI");
  console.log("  restart [opts]    stop Engine, rebuild stale Web UI, and start fresh");
  console.log("  web [vite opts]   ensure Engine is running and start Vite HMR dev server");
  console.log("  build             force-rebuild the Web UI (apps/web/dist)");
  console.log("  logs [-f] [-n N]  view or follow daemon.log");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dataDir = resolveDataDir(process.env);
  const command = args[0];

  if (command === "build") {
    if (args.length !== 1) throw new Error("Usage: evdev build");
    buildWeb();
    return;
  }

  if (command === "restart") {
    process.exitCode = await runRestart(args.slice(1), dataDir);
    return;
  }

  if (command === "web") {
    process.exitCode = await runWeb(args.slice(1), dataDir);
    return;
  }

  if (command === "logs") {
    process.exitCode = await runLogs(args.slice(1), dataDir);
    return;
  }

  if (requiresWebDist(args)) ensureWebDist();

  const finalArgs = isStartInvocation(args) ? await prepareStartArgs(args, dataDir) : args;
  process.exitCode = await runCli(finalArgs);

  if (command === "status" && !hasHelpOrVersionFlag(args) && !(await readRunningEngine(dataDir))) {
    const spec = parsePortSpec([], process.env);
    if (spec.kind !== "invalid" && spec.port > 0 && !(await isPortAvailable(spec.port))) {
      const occupant = await describePortOccupant(spec.port);
      console.log(`Note: port ${spec.port} is currently in use by ${occupant}.`);
    }
  }

  if (args.some((arg) => ["help", "--help", "-h"].includes(arg))) {
    printDevHints();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
