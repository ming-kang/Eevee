import { spawn } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { basename, posix, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage } from "@eevee/agent";
import { type OpenWorkspaceFileRequest, opensInDefaultApp } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { resolveInsideWorkspace } from "./workspace-files.ts";

const FAILURE_WINDOW_MS = 1500;

type NativeCommand = { readonly command: string; readonly args: readonly string[] };

export function nativeOpenCommand(
  platform: NodeJS.Platform,
  action: OpenWorkspaceFileRequest["action"],
  path: string,
  systemRoot = "C:\\Windows",
): NativeCommand {
  switch (platform) {
    case "win32":
      return {
        command: win32.join(systemRoot, "explorer.exe"),
        args: [action === "reveal" ? `/select,"${path}"` : `"${path}"`],
      };
    case "darwin":
      return { command: "/usr/bin/open", args: action === "reveal" ? ["-R", path] : [path] };
    default:
      return { command: "xdg-open", args: [action === "reveal" ? posix.dirname(path) : path] };
  }
}

async function launchNative({ command, args }: NativeCommand): Promise<void> {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    // Explorer splits its arguments on commas unless only the path is quoted.
    windowsVerbatimArguments: true,
  });
  child.unref();
  await once(child, "spawn");
  // Explorer exits with 1 even when it succeeds.
  if (process.platform === "win32") return;
  const code = await Promise.race([
    once(child, "exit").then(([exitCode]) => exitCode as number | null),
    delay(FAILURE_WINDOW_MS, 0),
  ]);
  if (code) throw new Error(`${command} exited with code ${code}`);
}

export async function openWorkspacePath(
  workspaces: readonly string[],
  { workspace, relPath, action }: OpenWorkspaceFileRequest,
  launch: (command: NativeCommand) => Promise<void> = launchNative,
): Promise<void> {
  const root = workspaces[workspace];
  if (root === undefined) throw new EngineError("workspace_not_found", "Unknown workspace index");
  const path = await resolveInsideWorkspace(root, relPath);
  if (action === "open") {
    if (!(await stat(path)).isFile())
      throw new EngineError("not_a_file", "Workspace path is not a file", {
        params: { path: relPath },
      });
    if (!opensInDefaultApp(basename(path)))
      throw new EngineError("invalid_request", "Files of this type can only be shown in a folder");
  }
  try {
    await launch(nativeOpenCommand(process.platform, action, path, process.env.SystemRoot));
  } catch (error) {
    throw new EngineError("native_open_failed", "The system could not open this path", {
      detail: errorMessage(error),
    });
  }
}
